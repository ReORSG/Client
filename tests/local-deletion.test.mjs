import core from "./wasm-core.mjs";
import {setRustCore} from "../web/shared/rust-core.js";
import {createHash} from "node:crypto";
import {deflateRawSync} from "node:zlib";
import assert from "node:assert/strict";
import test from "node:test";
import {importSelectedAsset, recoverAssetOperations, repairCommittedImportedAsset, repairCommittedImportedAssets,
  requireSettledAssetOperations, withAssetImportJob} from "../web/data/legacy-import/asset-operation-recovery.js";
import {LocalDeletion} from "../web/data/local-deletion/local-deletion.js";
import {storeStaticFile, verifyCachedStaticFile} from "../web/data/distribution/distribution-files.js";
import {stageClientBuild} from "../web/data/client-build/client-build-candidate.js";
import {installDictionarySettingsUI} from "../web/data/dictionary/dictionary-settings-ui.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../web/data/dictionary/dictionary-release.js";
import {repairSavedDictionaryRelease} from "../web/data/dictionary/dictionary-release-repair.js";
import {checkSavedTitle, prepareStartupGameData} from "../web/data/game-assets/startup-game-data.js";
import {checkGameplayEntry} from "../web/scene/gameplay-entry.js";
import {prepareStartupLocalAssets} from "../web/data/startup/startup-local-assets.js";
import {prepareStartupDictionaries} from "../web/data/dictionary/startup-dictionaries.js";
import {installAudioSettings, readAudioSettings} from "../web/audio/audio-settings.js";
import {QuestStartSettings, readQuestStartSettings} from "../web/quest/admission/quest-start-settings.js";
import {allocateLocalId,assetImportTransaction,bindLocalOperationSession,deletionPolicy,generation,guardedWrite,localOperationSession,offlineTransaction,OFFLINE_SAVE_CHANNEL,verifyLocalOperationSession} from "../web/data/storage/offline-store.js";
import {QuestPartyStorage} from "../web/quest/party/quest-party-storage.js";
import {acquireQuestLease, acquireQuestSelectionLease, discardUnavailableCheckpoint, questBlocksDataSwitch,
  readQuestRecovery, resumeQuestCheckpoint} from "../web/quest/storage/quest-storage.js";
import {updateQuestReward} from "../web/quest/storage/quest-reward-storage.js";
import {GameAssets} from "../web/data/game-assets/game-assets.js";
import {selectClientBuild, selectedClientBuild} from "../web/data/client-build/client-build-storage.js";
import {QuestFieldVisuals} from "../web/quest/battle/quest-field-visuals.js";
import {QuestBattleController} from "../web/quest/battle/quest-battle-controller.js";
import {QuestClock} from "../web/quest/battle/quest-clock.js";
import {prepareDecodedAudio} from "../web/audio/decoded-audio.js";

function dictionaryFixture(...sources) {
  const entries = sources.map(source => typeof source === "string" ? [source,null] : source);
  const directories = [...new Set(entries.map(([path]) => "./assets" + (path.includes("/") ? "/"+path.slice(0,path.lastIndexOf("/")) : "")))].sort();
  const files = {}, hash_groups = {};
  for (const [path,hash] of entries) {
    const name = path.split("/").at(-1);
    const directory = "./assets" + (path.includes("/") ? "/"+path.slice(0,path.lastIndexOf("/")) : "");
    const index = directories.indexOf(directory);
    (files[name] ??= []).push(index);
    if (hash) ((hash_groups[name] ??= {})[hash] ??= []).push(index);
  }
  for (const candidates of Object.values(files)) candidates.sort((a,b) => a-b);
  for (const groups of Object.values(hash_groups)) for (const candidates of Object.values(groups)) candidates.sort((a,b) => a-b);
  return JSON.stringify({directories,files,hash_groups});
}
const emptyDictionary = dictionaryFixture();

test("audio preparation evicts a cached key only after explicit key verification failure", async t => {
  const env = browser();
  t.after(() => env.restore());
  const requestLock = navigator.locks.request;
  navigator.locks.request = (name, options, work) => typeof options === "function"
    ? requestLock(name, {mode:"exclusive"}, options) : requestLock(name, options, work);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  t.after(() => previous ? Object.defineProperty(globalThis, "Worker", previous) : delete globalThis.Worker);
  let code = "pcm_decode_failed";
  let keyPassedToWorker;
  Object.defineProperty(globalThis, "Worker", {configurable:true, value:class {
    postMessage({id,cachedKey}) {
      keyPassedToWorker = cachedKey;
      queueMicrotask(() => this.onmessage({data:{id, ok:false, error:"fixture failure", code}}));
    }
    terminate() {}
  }});
  const path = "cache/temp/decode/keys.json";
  const filename = "fixture.hca";
  const hash = "a".repeat(64);
  const id = JSON.parse(core.audio_cache("id", JSON.stringify([filename, hash]))).value;
  const cache = JSON.stringify({schema_version:1,entries:{[id]:{filename,sha256:hash,key_decimal:"41"}}});
  env.files.set(path, cache);
  const read = () => prepareDecodedAudio(new Uint8Array([0]), hash, filename, "hca");
  await assert.rejects(read(), {supportCode:"pcm_decode_failed"});
  assert.equal(env.files.get(path), cache);
  code = "key_not_found";
  env.readbacks.set(path, () => { throw new DOMException("Cache unavailable", "NotReadableError"); });
  await assert.rejects(read(), {supportCode:"key_not_found"});
  assert.equal(keyPassedToWorker, "");
  assert.equal(env.files.get(path), cache);
  env.readbacks.delete(path);
  const stagedPath = "cache/temp/decode/keys.pending.json";
  env.readbacks.set(stagedPath, "bad readback");
  await assert.rejects(read(), {supportCode:"key_not_found"});
  assert.equal(env.files.get(path), cache);
  assert.equal(env.files.has(stagedPath), false);
  env.readbacks.delete(stagedPath);
  await assert.rejects(read(), {supportCode:"key_not_found"});
  assert.deepEqual(JSON.parse(await new Blob([env.files.get(path)]).text()), {schema_version:1,entries:{}});
  assert.equal(env.files.has(stagedPath), false);
});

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
import {enterQuestSession, questBattleEntry} from "../web/quest/admission/quest-entry.js";
import {QuestRewardView} from "../web/quest/results/quest-reward-view.js";
import {publishVerifiedAssets, replaceVerifiedAssets} from "../web/data/managed-assets/managed-asset-publication.js";
import {activateStagedDistribution} from "../web/data/distribution/distribution.js";
import {applyClientBuild} from "../web/data/client-build/client-build-apply.js";
import {gameDataError} from "../web/data/game-assets/game-data-diagnostics.js";
import {collectDistributionFiles} from "../web/data/distribution/distribution-downloads.js";
import {assetPolicy, opfsDirectory} from "../web/shared/io.js";
import {projectBuildMetadata} from "../web/data/distribution/distribution-manifest-projection.js";
import {checkOfflineDrawStorage, normalizeInitialInventory, prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt, readOfflineHomeProgress,
  saveOfflineDraw} from "../web/economy/offline-economy.js";
import {readEnemyDisplaySettings, saveEnemyDisplaySelection} from "../web/quest/display-settings/enemy-display-settings.js";
import {installDisplayModelSettings} from "../web/quest/display-settings/display-model-settings-ui.js";
import {readCharacterMovementModel, resolveCharacterDisplay, saveCharacterDisplaySelection, removeCharacterDisplaySelection} from "../web/quest/display-settings/character-display-settings.js";
import {activateDictionaryGeneration} from "../web/data/dictionary/dictionary-activation.js";
import {activeDictionaryMatchesManifest, prepareDictionaryFromRevision,
  repairActiveDictionaryGeneration} from "../web/data/dictionary/dictionary-generation.js";
import {planStaticDictionaryReplacement} from "../web/data/dictionary/dictionary-replacement-plan.js";
import {syncDictionaryPointer} from "../web/data/dictionary/dictionary-pointer.js";
import {appendImportItems, completeImportEnumeration, createImportJob, finishImportJob, listWaitingImportJobs} from "../web/data/legacy-import/asset-import-records.js";
import {commitDirectImportBatch, prepareDirectImportBatch} from "../web/data/legacy-import/asset-import-batches.js";
import {importDirectFiles, placeReadyImports, resumeImportFiles, stageImportFiles} from "../web/data/legacy-import/asset-import-controller.js";
import {placeWaitingAssetJob} from "../web/data/legacy-import/asset-ready-placement.js";
import {stageImportPayloads} from "../web/data/legacy-import/asset-import-payloads.js";
import {readAssetVerification, recordAssetVerification} from "../web/data/storage/asset-verification.js";
import {readZipEntries, streamZipEntry} from "../web/data/legacy-import/input/asset-import-zip.js";
import {createZipReader} from "../web/data/distribution/packages/user-zip-reader.js";
import {SceneAssets} from "../web/scene/scene-assets.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../web/data/storage/asset-writer-state.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../web/data/storage/offline-store.js";
import {backupPath, importDestinations, pendingRecoveryImports, persistRecoveryImport,
  recoverInterruptedImports} from "../web/data/storage/recovery-import-journal.js";
import {groupRecoveryDestinations, inspectRecoveryDestinations, planRecoverySource} from "../web/data/recovery-import-plan.js";
import {placeRecoveryBatch} from "../web/data/recovery-import-placement.js";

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
    completeMovement: (movement,event) => { calls.push([movement.name,event]); return {ok:true}; },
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

// In-memory browser boundaries, with atomic transaction commit and injectable OPFS failures.
function browser() {
  const records=new Map([["asset-writer-store-uninitialized", true]]);
  const files=new Map(),held=new Set(),failures=new Set(),removed=[];
  const directories = new Set();
  const writes = [];
  const readbacks = new Map();
  const beforeWrites = new Map();
  const abortFailures = new Set();
  const movePaths = new Set();
  const refusedMoves = new Set();
  const notFound=()=>Object.assign(new Error("missing"),{name:"NotFoundError"});
  const directory=(prefix="")=>({kind:"directory", prefix,
    async getDirectoryHandle(name,{create=false}={}) {
      const path=prefix+name+"/";
      if (!create && !directories.has(path) && ![...files.keys()].some(key => key.startsWith(path))) throw notFound();
      if (create) directories.add(path);
      return directory(path);
    },
    async *entries(){
      const names=new Set([...files.keys(), ...directories].filter(key=>key !== prefix && key.startsWith(prefix)).map(key=>key.slice(prefix.length).split('/')[0]));
      for(const name of names){const path=prefix+name;
        yield [name,files.has(path)?await this.getFileHandle(name):directory(path+"/")];}
    },
    async getFileHandle(name,{create=false}={}) {
      const path=prefix+name;if(!create&&!files.has(path))throw notFound();
      return {kind:"file",async getFile(){
        if(!files.has(path))throw notFound();
        const readback = readbacks.get(path);
        const value = (typeof readback === "function" ? readback() : readback) ?? files.get(path);
        return value instanceof Blob ? value : new Blob([value]);
      },
        ...(movePaths.has(path) ? {async move(target, filename) {
          if (refusedMoves.has(path)) throw new Error("synthetic unsupported move");
          if (!files.has(path)) throw notFound();
          files.set(target.prefix + filename, files.get(path));
          files.delete(path);
        }} : {}),
        async createWritable() {
          let staged;
          return {
            async write(value) { beforeWrites.get(path)?.(); staged = value; },
            async close() {
              if (failures.has(path)) throw new Error("synthetic write failure");
              files.set(path, staged);
              writes.push(path);
            },
            async abort() {
              if (abortFailures.has(path)) throw new Error("synthetic abort failure");
            },
          };
        }};
    },
    async removeEntry(name, {recursive = false} = {}) {
      const path = prefix + name;
      if (failures.has(path)) throw new Error("synthetic delete failure");
      const matches = [...files.keys()].filter(key => key === path || (recursive && key.startsWith(path + "/")));
      const child = path + "/";
      if (directories.has(child) && !recursive && [...files.keys(), ...directories].some(key => key !== child && key.startsWith(child)))
        throw Object.assign(new Error("directory is not empty"), {name:"InvalidModificationError"});
      if (!matches.length && !directories.has(child)) throw notFound();
      for (const key of matches) files.delete(key);
      for (const key of directories)
        if (key === child || (recursive && key.startsWith(child))) directories.delete(key);
      removed.push(path);
    }
  });
  const imports = new Map(["asset_import_jobs", "asset_import_items", "asset_import_batches",
    "asset_verification", "asset_repair_operations"]
    .map(name => [name, new Map()]));
  const db={version:9,close(){},transaction(_name,mode){
    const writes = [];
    const drafts = new Map();
    let aborted = false;
    const read = value => {
      const request = {};
      queueMicrotask(() => {
        request.result = structuredClone(value);
        request.onsuccess?.();
      });
      return request;
    };
    const tx={abort(){aborted=true;setImmediate(()=>tx.onabort?.());},objectStore(name){
      const original = imports.get(name) ?? records;
      if (!drafts.has(original)) drafts.set(original, new Map(original));
      const store = drafts.get(original);
      return {
        get: key => read(store.get(key)),
        getAll: () => read([...store.values()]),
        put(value,key){
          assert.equal(mode,"readwrite");
          if (failures.has(name + ":" + key)) throw new Error("synthetic IndexedDB write failure");
          const copy = structuredClone(value);
          store.set(key, copy);
          writes.push(() => original.set(key, copy));
        },
        delete(key){assert.equal(mode,"readwrite");store.delete(key);writes.push(() => original.delete(key));},
        add(value, key) {
          if (store.has(key) ||
              (name === "asset_import_items" && this.index().contains(value.job_id, value.source_index)) ||
              (name === "asset_import_batches" && [...store.values()].some(batch => batch.job_id === value.job_id))) {
            tx.abort();
            return;
          }
          this.put(value, key);
        },
        index(indexName) {
          if (indexName === "status")
            return {getAll: status => read([...store.values()].filter(job => job.status === status))};
          if (indexName === "state")
            return {getAll: status => read([...store.values()].filter(item => item.state === status))};
          if (indexName === "job_state")
            return {count: ([job, state]) => read([...store.values()].filter(item => item.job_id === job && item.state === state).length)};
          if (indexName === "job")
            return {
              getAll: job => read([...store.values()].filter(item => item.job_id === job)),
              openCursor(job) {
                const items = [...store.values()].filter(item => item.job_id === job).values();
                const request = {};
                const advance = () => queueMicrotask(() => {
                  const {done, value} = items.next();
                  request.result = done ? null : {value:structuredClone(value), continue:advance};
                  request.onsuccess?.();
                });
                advance();
                return request;
              },
            };
          if (indexName === "operation")
            return {getAll: operation => read([...store.values()].filter(plan => plan.operation_id === operation))};
          const find = (job, source) => [...store.values()].find(item => item.job_id === job && item.source_index === source);
          return {contains:find, getKey:([job, source]) => read(find(job, source)?.import_id)};
        },
      };
    }};
    setImmediate(()=>{if(!aborted){for(const write of writes) write();tx.oncomplete?.();}});return tx;
  }};
  const navigatorDescriptor=Object.getOwnPropertyDescriptor(globalThis,"navigator"),idbDescriptor=Object.getOwnPropertyDescriptor(globalThis,"indexedDB");
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{storage:{async getDirectory(){return directory();}},locks:{
    async request(name,_options,work){if(held.has(name))return work(null);held.add(name);try{return await work({name});}finally{held.delete(name);}}
  }}});
  Object.defineProperty(globalThis,"indexedDB",{configurable:true,value:{open(){const request={};queueMicrotask(()=>{request.result=db;request.onsuccess();});return request;}}});
  return {records,imports,files,held,failures,abortFailures,movePaths,refusedMoves,removed,writes,readbacks,beforeWrites,restore(){
    if(navigatorDescriptor)Object.defineProperty(globalThis,"navigator",navigatorDescriptor);else delete globalThis.navigator;
    if(idbDescriptor)Object.defineProperty(globalThis,"indexedDB",idbDescriptor);else delete globalThis.indexedDB;
  }};
}

test("startup opens local storage without modifying legacy material import data", async t => {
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
  const stagedSource = "cache/temp/user_import/source-1";
  const placedMaterial = "assets/images/existing.png";
  env.files.set(stagedSource, "legacy staged bytes");
  env.files.set(placedMaterial, "legacy placed bytes");
  assert.equal((await prepareStartupLocalAssets()).ok, true);
  assert.equal(typeof listeners.get("visibilitychange"), "function");
  assert.equal(env.files.get(stagedSource), "legacy staged bytes");
  assert.equal(env.files.get(placedMaterial), "legacy placed bytes");
  assert.deepEqual(env.writes, []);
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

test("one successful audio use does not validate another and invalidation discards late decodes", async () => {
  const assets = new SceneAssets();
  const path = "./assets/audio/test.hca";
  const hash = "a".repeat(64);
  const invalidations = [];
  assets.assetEvents.addEventListener("asset_invalidated", event => invalidations.push(event.detail));
  assets.bytes = async () => ({path:"audio/test.hca", hash});
  const audio = {};
  const {signal} = new AbortController();
  const admission = assets.trackAdmissionAssets(signal);
  const voice = await assets.decodeForUse(path, "voice", signal, loaded => loaded, () => {});
  assert.equal(voice.isCurrentAsset(), true);
  assert.equal(assets.useValidation(path, hash, "voice").state, "usable");
  assert.deepEqual(assets.useValidation(path, hash, "voice").runtime_key, [path, hash, null, "voice", 1]);
  assert.equal(assets.useValidation(path, hash, "bgm").state, "not_checked");
  await assert.rejects(assets.decodeForUse(path, "bgm", undefined, () => {
    throw Object.assign(new Error("Invalid header"), {supportCode:"header_invalid"});
  }, () => {}));
  assert.equal(assets.useValidation(path, hash, "bgm").error, "header_invalid");
  assert.equal(admission.active(), true);
  await assert.rejects(assets.decodeForUse(path, "voice", undefined, () => {
    throw new Error("Decoder rejected the same Voice input");
  }, () => {}));
  assert.equal(admission.active(), false);
  admission.close();

  let announce;
  const started = new Promise(resolve => { announce = resolve; });
  let resolveDecode;
  const completion = new Promise(resolve => { resolveDecode = resolve; });
  const disposed = [];
  const late = assets.decodeForUse(path, "se", undefined, () => {
    announce();
    return completion;
  }, resource => disposed.push(resource));
  await started;
  assert.equal(assets.useValidation(path, hash, "se").state, "checking");
  assets.invalidateDictionaries({generation:2, reason:"dictionary_generation_changed"});
  resolveDecode(audio);
  await assert.rejects(late, /失効/);
  assert.deepEqual(disposed, [audio]);
  assert.deepEqual(invalidations, [{path, old_hash:hash, new_hash:hash, old_generation:null, new_generation:2,
    reason:"dictionary_generation_changed", local_change_revision:1}]);
  assert.equal(assets.useValidation(path, hash, "se").state, "not_checked");
  let released = 0;
  const dictionary = {paths:new Set(["test.hca"]), audio:{free() { released++; }}};
  assets.dictionaries.set("hca",dictionary);
  await assets.decodeForUse(path, "voice", undefined, () => audio, () => {});
  assets.invalidateRuntimeAssets("local_cache_deleted");
  assert.equal(assets.dictionaries.get("hca"),dictionary);
  assert.equal(assets.useValidation(path, hash, "voice").state,"not_checked");
  assert.equal(voice.isCurrentAsset(), false);
  assert.equal(released, 0);
  assets.invalidateDictionaries();
  assets.invalidateDictionaries();
  assert.equal(released, 1);
});

test("cancelling a static distribution write preserves the previous committed file", async t => {
  const env = browser();
  t.after(() => env.restore());
  const parts = ["game", "versions", "7", "index.html"];
  const path = parts.join("/");
  const bytes = new TextEncoder().encode("new shell");
  const entry = {path:"index.html", size_bytes:bytes.length, sha256:createHash("sha256").update(bytes).digest("hex")};
  const controller = new AbortController();
  env.files.set(path, "previous shell");
  env.beforeWrites.set(path, () => controller.abort());
  await assert.rejects(storeStaticFile(parts, bytes, entry, "static", controller.signal), {name:"AbortError"});
  assert.equal(env.files.get(path), "previous shell");
  assert.deepEqual(env.writes, []);
});

test("initial distribution verifies preview dependencies and reuses staged OPFS shell bytes", async t => {
  const env = browser();
  t.after(() => env.restore());
  const prior = Object.getOwnPropertyDescriptor(globalThis, "caches");
  t.after(() => prior ? Object.defineProperty(globalThis, "caches", prior) : delete globalThis.caches);
  const entries = new Map();
  Object.defineProperty(globalThis, "caches", {configurable:true, value:{has:async () => true, open:async () => ({
    put:async (url, response) => entries.set(String(url), response),
    match:async url => entries.get(String(url))?.clone(),
    keys:async () => [...entries.keys()].map(url => new Request(url)),
    delete:async url => entries.delete(String(url)),
  })}});
  const root = "https://client.invalid/";
  const bytes = new TextEncoder().encode("pinned manifest");
  const hash = data => createHash("sha256").update(data).digest("hex");
  const html = "verified shell";
  env.files.set("game/versions/7/static_manifest.json", new Blob([bytes]));
  env.files.set("game/versions/7/index.html", html);
  const previewFile = "assets/fallback_assets/preview.png";
  const retriedFile = "assets/fallback_assets/retried.png";
  const unlistedFile = "assets/loading/legacy.png";
  env.files.set(unlistedFile, "legacy OPFS asset");
  const progressScenePath = "assets/scene/scene_downloading.json";
  const filenames = ["index.html", "assets/scene/scene_index.json", progressScenePath,
    previewFile, retriedFile];
  const source = new Map(filenames.slice(1).map(path => [path, new TextEncoder().encode(path)]));
  source.set("assets/scene/scene_index.json", new TextEncoder().encode(JSON.stringify({scenes:[{
    scene_name:"scene_downloading", scene_id:createHash("sha256").update("scene_downloading").digest().readUIntBE(0, 6), path:"./" + progressScenePath,
  }]})));
  const candidate = {id:7, bytes, manifestHash:hash(bytes), files:filenames.map(path => {
    const content = source.get(path) ?? new TextEncoder().encode(html);
    return {path:"./" + path, size_bytes:content.length, sha256:hash(content)};
  })};
  const savedState = Object.getOwnPropertyDescriptor(globalThis, "reorsgClientBuildState");
  t.after(() => savedState ? Object.defineProperty(globalThis, "reorsgClientBuildState", savedState)
    : delete globalThis.reorsgClientBuildState);
  let persisted = {active:{...candidate, cacheName:"active"}};
  Object.defineProperty(globalThis, "reorsgClientBuildState", {configurable:true, value:async () => persisted});
  for (const field of ["pending", "preparing", "dictionaryJournal"]) {
    persisted = {...persisted, [field]:{}};
    const repair = await stageClientBuild(candidate, root, () => assert.fail("Repair must not start"), {repairActive:true});
    assert.equal(repair.kind, "deferred");
    assert.equal(repair.diagnostic, "build_or_dictionary_update_pending");
    assert.equal(entries.size, 0);
    assert.deepEqual(env.writes, []);
    delete persisted[field];
  }
  const fetched = [];
  const obsoleteScene = "assets/scene/deleted/old.json";
  const obsoleteStorage = "assets/.versions/7/scene/deleted/old.json";
  env.files.set(obsoleteStorage, "invalid retired JSON");
  entries.set(root + obsoleteScene, new Response("invalid retired JSON"));
  const otherGeneration = "assets/.versions/6/scene/deleted/old.json";
  env.files.set(otherGeneration, "previous generation");
  let readPreviewAsset;
  let closePreviewAssets;
  const progress = [];
  const staged = await stageClientBuild(candidate, root, (_task, done, total, bytes) => {
    progress.push({done, total, bytes});
  }, {
    initial:true, readSource(entry) {
      fetched.push(entry.path);
      if (entry.path === retriedFile && fetched.indexOf(retriedFile) === fetched.length - 1)
        return {ok:false, kind:"network", error:"Preview transfer interrupted"};
      return {ok:true, value:source.get(entry.path) ?? assert.fail("Verified staged bytes must be reused")};
    },
    async onInitialScene({readBuildAsset, closeBuildAssets}) {
      readPreviewAsset = readBuildAsset;
      closePreviewAssets = closeBuildAssets;
      const reads = await Promise.all([readBuildAsset(previewFile), readBuildAsset(previewFile)]);
      assert.equal(reads[0], reads[1]);
      assert.equal(await reads[0].blob.text(), previewFile);
      assert.equal(reads[0].hash, hash(source.get(previewFile)));
      await assert.rejects(readBuildAsset(unlistedFile), /配布目録/);
      await assert.rejects(readBuildAsset(retriedFile), /Preview transfer interrupted/);
    },
  });
  assert.deepEqual(fetched, [...filenames.slice(1), retriedFile]);
  assert.equal(env.files.has(obsoleteStorage), false);
  assert.equal(entries.has(root + obsoleteScene), false);
  assert.equal(env.files.get(otherGeneration), "previous generation");
  assert.deepEqual(progress.at(-1), {done:filenames.length, total:filenames.length,
    bytes:{received:0, total:candidate.files.reduce((sum, entry) => sum + entry.size_bytes, 0)}});
  assert.equal(await entries.get(root + retriedFile).clone().text(), retriedFile);
  assert.throws(() => readPreviewAsset("index.html"), /依存範囲/);
  assert.equal((await readPreviewAsset(previewFile)).hash, hash(source.get(previewFile)));
  closePreviewAssets();
  assert.throws(() => readPreviewAsset(previewFile), /依存範囲/);
  assert.equal(staged.ok, false);
  assert.match(staged.error, /Service Worker/);
  assert.equal(await entries.get(root + "index.html").clone().text(), html);
  assert.equal(env.writes.includes("game/versions/7/index.html"), false);
  const candidateCache = await caches.open();
  const shellEntry = {...candidate.files[0], path:"index.html"};
  assert.deepEqual(await verifyCachedStaticFile(candidateCache, root + "index.html", shellEntry, "static", {verifyOnly:true}), {ok:true,value:null});
  const badHash = {...shellEntry, sha256:hash("other")};
  assert.equal((await verifyCachedStaticFile(candidateCache, root + "index.html", badHash, "static", {verifyOnly:true})).diagnostic, "hash_mismatch");
  const badSize = {...shellEntry, size_bytes:1};
  assert.equal((await verifyCachedStaticFile(candidateCache, root + "index.html", badSize, "static", {verifyOnly:true})).diagnostic, "size_mismatch");

  const optional = "./assets/scene/gacha.json";
  const optionalCandidate = {...candidate, files:[...candidate.files,
    {path:optional, kind:"scene_json", size_bytes:1, sha256:hash("x")}]};
  const mismatched = await stageClientBuild(optionalCandidate, root, () => {}, {
    initial:true, allowUnavailableFeatures:true,
    readSource:() => assert.fail("Scene index mismatch must precede Scene retrieval"),
  });
  assert.equal(mismatched.kind, "invalid_published_data");
  assert.equal(mismatched.path, "assets/scene/scene_index.json");
  const indexPath = "assets/scene/scene_index.json";
  const index = JSON.parse(new TextDecoder().decode(source.get(indexPath)));
  index.scenes.push({scene_name:"gacha", scene_id:createHash("sha256").update("gacha").digest().readUIntBE(0, 6), path:optional});
  const indexBytes = new TextEncoder().encode(JSON.stringify(index));
  env.files.set("assets/.versions/7/scene/scene_index.json", new Blob([indexBytes]));
  entries.set(root + indexPath, new Response(indexBytes));
  const oversized = await stageClientBuild({...candidate, files:[...candidate.files.map(entry =>
    entry.path === "./" + indexPath ? {...entry, size_bytes:indexBytes.length, sha256:hash(indexBytes)} : entry),
    {path:optional, kind:"scene_json", size_bytes:1, sha256:hash("x")}]}, root, () => {}, {
    initial:true, allowUnavailableFeatures:true,
    readSource(entry) {
      assert.equal(entry.path, optional.slice(2));
      return {ok:false, kind:"network", diagnostic:"size_mismatch", actualSize:2, httpStatus:200};
    },
  });
  assert.equal(oversized.kind, "corrupt");
  assert.equal(oversized.path, optional.slice(2));
  assert.equal(oversized.logContext.actual_size, 2);
});

test("fixed dictionary repair downloads only files missing from the verified local generation", async t => {
  const env = browser();
  const selected = selectedClientBuild();
  const buildState = globalThis.reorsgClientBuildState;
  const fetch = globalThis.fetch;
  t.after(() => {
    env.restore();
    selectClientBuild(selected);
    globalThis.reorsgClientBuildState = buildState;
    globalThis.fetch = fetch;
  });
  const hash = value => createHash("sha256").update(value).digest("hex");
  const extensions = ["css","exportjson","hca","html","jpg","js","json","plist","png","usm"];
  const runtimeExtensions = ["exportjson","hca","jpg","plist","png","usm"];
  const metadata = {size_bytes:emptyDictionary.length, sha256:hash(emptyDictionary)};
  const manifest = JSON.stringify({schema_version:1, dictionary_version:7, dictionary_schema_version:2,
    source_commit_sha:"a".repeat(40), files:extensions.map(extension => ({path:`${extension}/assets_dict.json`, ...metadata}))});
  const root = "assets/dict/generations/12/";
  env.files.set(root + "asset_dictionary_manifest.json", manifest);
  for (const extension of extensions.filter(extension => extension !== "png"))
    env.files.set(root + extension + "/assets_dict.json", emptyDictionary);
  const dictionary = {generation_id:12, active_revision:3, commit_sha:"a".repeat(40), release_tag:null,
    validation_level:"digest_verified", dictionary_version:7, dictionary_schema_version:2, manifest_sha256:hash(manifest),
    files:Object.fromEntries(runtimeExtensions.map(extension => [extension,metadata]))};
  const active = {id:7, manifestHash:"b".repeat(64), active_revision:3, dictionary};
  selectClientBuild(active);
  globalThis.reorsgClientBuildState = async () => ({active});
  const requests = [];
  globalThis.fetch = async url => {
    requests.push(String(url));
    return new Response(emptyDictionary + "\n");
  };
  const oversized = await repairSavedDictionaryRelease();
  assert.equal(oversized.kind,"corrupt");
  assert.equal(oversized.diagnostic,"size_mismatch");
  assert.equal(oversized.logContext.actual_size,emptyDictionary.length + 1);
  assert.deepEqual(requests,["./dictionaries/7/png/assets_dict.json"]);
  assert.deepEqual(env.writes,[]);
  requests.length = 0;
  globalThis.fetch = async url => {
    requests.push(String(url));
    return new Response(emptyDictionary);
  };
  const dictionaryProgress = [];
  const cancelRepair = new AbortController();
  env.beforeWrites.set(root + "png/assets_dict.json", () => cancelRepair.abort());
  await assert.rejects(repairSavedDictionaryRelease({signal:cancelRepair.signal}), {name:"AbortError"});
  assert.equal(env.files.has(root + "png/assets_dict.json"),false);
  assert.equal(env.files.has("assets/dict/active.json"),false);
  env.beforeWrites.delete(root + "png/assets_dict.json");
  requests.length = 0;
  assert.equal((await repairSavedDictionaryRelease({
    onProgress:(_task, done, total, bytes) => dictionaryProgress.push({done, total, bytes}),
  })).ok, true);
  assert.deepEqual(dictionaryProgress.at(-1), {
    done:extensions.length, total:extensions.length,
    bytes:{received:metadata.size_bytes, total:extensions.length * metadata.size_bytes},
  });
  assert.deepEqual(requests, ["./dictionaries/7/png/assets_dict.json"]);
  const pointer = "assets/dict/active.json";
  assert.deepEqual(env.writes, [root + "png/assets_dict.json", pointer]);
  assert.deepEqual(JSON.parse(await new Blob([env.files.get(pointer)]).text()), dictionary);

  const newer = {...JSON.parse(manifest), dictionary_version:8};
  const changed = emptyDictionary + "\n";
  Object.assign(newer.files[0], {size_bytes:Buffer.byteLength(changed), sha256:hash(changed)});
  const candidate = JSON.stringify(newer);
  globalThis.fetch = async url => {
    requests.push(String(url));
    return new Response(changed);
  };
  const staged = await stageDictionaryRelease({
    manifest:newer, prefix:"dictionaries/8/", hash:hash(candidate), bytes:new TextEncoder().encode(candidate),
  }, {expectedActive:active});
  assert.equal(staged.ok, true);
  assert.deepEqual(requests, ["./dictionaries/7/png/assets_dict.json", "./dictionaries/8/css/assets_dict.json"]);
  assert.equal(env.files.get(root + "css/assets_dict.json"), emptyDictionary);
  const candidateRoot = `assets/dict/generations/${staged.value.generation.generationId}/`;
  assert.equal(await new Blob([env.files.get(candidateRoot + "css/assets_dict.json")]).text(), changed);
  const previousWrites = env.writes.length;
  const pinned = await checkDictionaryRelease(undefined, {
    version:8, hash:hash(candidate), generation_id:staged.value.generation.generationId,
  }, "https://client.test/");
  assert.equal(pinned.ok, true);
  assert.equal(pinned.value.hash, hash(candidate));
  assert.deepEqual(pinned.value.manifest, newer);
  const resumed = await stageDictionaryRelease({
    manifest:newer, prefix:"dictionaries/8/", hash:hash(candidate), bytes:new TextEncoder().encode(candidate),
  }, {initialScope:"https://client.test/", initialGenerationId:staged.value.generation.generationId});
  assert.deepEqual(resumed, staged);
  assert.equal(env.writes.length, previousWrites);
  assert.equal(requests.length, 2);
  const cached = new Map();
  const cachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", {configurable:true, value:{open:async () => ({
    match:async url => cached.get(String(url))?.clone(),
    put:async (url, response) => cached.set(String(url), response),
  })}});
  try {
    selectClientBuild(null);
    env.files.set(candidateRoot + "css/assets_dict.json", "bad saved bytes");
    const repaired = await stageDictionaryRelease({
      manifest:newer, prefix:"dictionaries/8/", hash:hash(candidate), bytes:new TextEncoder().encode(candidate),
    }, {initialScope:"https://client.test/", initialGenerationId:staged.value.generation.generationId});
    assert.equal(repaired.ok, true);
    assert.deepEqual(requests.slice(2), ["./dictionaries/8/css/assets_dict.json"]);
    assert.equal(env.files.get(candidateRoot + "css/assets_dict.json"), "bad saved bytes");
  } finally {
    if (cachesDescriptor) Object.defineProperty(globalThis, "caches", cachesDescriptor);
    else delete globalThis.caches;
    selectClientBuild(active);
  }
  const writesAfterRepair = env.writes.length;
  globalThis.fetch = async () => {
    globalThis.reorsgClientBuildState = async () => ({active:{...active, active_revision:4}});
    return new Response(changed);
  };
  const stale = await stageDictionaryRelease({
    manifest:newer, prefix:"dictionaries/8/", hash:hash(candidate), bytes:new TextEncoder().encode(candidate),
  }, {expectedActive:active});
  assert.equal(stale.diagnostic, "dictionary_generation_changed");
  assert.equal(env.writes.length, writesAfterRepair);
});

test("gameplay entry accepts a verified empty dictionary and checks the fallback image", async t => {
  const env = browser();
  t.after(() => env.restore());
  const events = [];
  const assets = {dictionaries:new Map([["png",{paths:new Set()}]]), async prepareDictionaries() {
    events.push("dictionary");
  }};
  const gameAssets = {async readCharacterFallbackImage() {
    events.push("fallback");
    return {ok:true, value:{close() { events.push("closed"); }}};
  }};
  assert.equal((await checkGameplayEntry("title", assets, gameAssets)).ok, true);
  assert.deepEqual(events, []);
  assert.equal((await checkGameplayEntry("edit_arena_formation", assets, gameAssets)).code,
    "ONLINE_FORMATION_LOGIN_REQUIRED");
  Object.defineProperty(navigator, "onLine", {value:false, configurable:true});
  assert.equal((await checkGameplayEntry("edit_guild_formation", assets, gameAssets, {connected:true})).code,
    "ONLINE_FORMATION_CONNECTION_REQUIRED");
  assert.deepEqual(events, []);
  env.held.add("asset-storage-io");
  assert.equal((await checkGameplayEntry("user/home", assets, gameAssets)).code, "STORAGE_BUSY");
  env.held.delete("asset-storage-io");
  const locks = navigator.locks;
  const request = locks.request;
  const controller = new AbortController();
  let release;
  locks.request = (name, options, work) => {
    assert.equal(name, "asset-storage-io");
    assert.equal(options.mode, "shared");
    assert.equal(options.signal, controller.signal);
    assert.equal(options.ifAvailable, undefined);
    return new Promise(resolve => { release = () => resolve(work({name})); });
  };
  try {
    const pending = checkGameplayEntry("user/home", assets, gameAssets, null, controller.signal);
    assert.deepEqual(events, []);
    release();
    assert.equal((await pending).ok, true);
    assert.deepEqual(events.splice(0), ["dictionary","fallback","closed"]);
  } finally {
    locks.request = request;
  }
  navigator.locks = undefined;
  try {
    assert.equal((await checkGameplayEntry("title", assets, gameAssets)).ok, true);
    assert.equal((await checkGameplayEntry("user/home", assets, gameAssets)).code, "STORAGE_LOCK_UNAVAILABLE");
  } finally {
    navigator.locks = locks;
  }
  assert.deepEqual(events, []);
  assert.equal((await checkGameplayEntry("user/home", assets, gameAssets)).ok, true);
  assert.deepEqual(events, ["dictionary","fallback","closed"]);
  Object.defineProperty(navigator, "onLine", {value:true, configurable:true});
  assert.equal((await checkGameplayEntry("edit_guild_formation", assets, gameAssets, {connected:true})).ok, true);
});

test("startup enters recovery before reading a title when the required fallback is missing", async () => {
  const inputs = {
    gameAssets:{prepareCharacterFallback:async () => ({ok:false, diagnostic:"fallback_not_ready"})},
    files:[], readScene:async () => assert.fail("Title must wait for common Client resources"),
    wasm:core, recoveryAssets:{}, signal:new AbortController().signal, startupDownloadCancel:{hidden:true},
  };
  for (const networkOnly of [false, true]) {
    const failure = await prepareStartupGameData({...inputs, networkOnly});
    assert.equal(failure.startupCode, "CHARACTER_FALLBACK_LOAD_FAILED");
    assert.equal(failure.path, "./assets/fallback_assets/character.png");
  }
});

test("startup reports a missing fixed Build dictionary without starting a new acquisition", async t => {
  const path = "./assets/dict/active.json";
  const error = Object.assign(new DOMException("Dictionary missing", "NotFoundError"), {assetPath:path});
  const activeBuild = {id:7, manifestHash:"a".repeat(64), cacheName:"build-7", active_revision:1};
  const previousBuild = selectedClientBuild();
  t.after(() => selectClientBuild(previousBuild));
  selectClientBuild(activeBuild);
  t.mock.method(globalThis, "reorsgClientBuildState", async () => ({active:activeBuild}));
  const {signal} = new AbortController();
  const result = await prepareStartupDictionaries({
    activeBuild, signal,
    sceneAssets:{prepareDictionaries:async () => { throw error; }},
    onCancelable:() => assert.fail("Fixed Build retry must not begin initial dictionary acquisition"),
  });
  assert.equal(result.startupCode, "ASSET_DICTIONARY_UNAVAILABLE");
  assert.equal(result.path, path);
  assert.equal(result.exception, error);
  const empty = await prepareStartupDictionaries({
    activeBuild, signal,
    sceneAssets:{prepareDictionaries:async () => {}, dictionaries:new Map([["png",{paths:new Set()}]])},
    onCancelable:() => assert.fail("A verified empty fixed dictionary must not trigger acquisition"),
  });
  assert.equal(empty.ok, true);
});

test("audio settings can be saved before any Scene or AudioContext is started", async t => {
  const env = browser();
  t.after(() => env.restore());
  const status = {};
  const fields = {bgm:{},se:{},voice:{}};
  const listeners = new Map();
  const form = {
    querySelector:selector => selector === "fieldset" ? {} : status,
    elements:{namedItem:name => fields[name]},
    addEventListener:(name, handler) => listeners.set(name,handler),
  };
  let currentAudio = null;
  const settings = installAudioSettings(form,{open:true,addEventListener(){}},() => currentAudio);
  await settings.loadSaved(null);
  assert.equal(fields.bgm.value,100);
  Object.assign(fields.bgm,{valueAsNumber:10});
  Object.assign(fields.se,{valueAsNumber:25});
  Object.assign(fields.voice,{valueAsNumber:0});
  await listeners.get("submit")({preventDefault(){}});
  assert.deepEqual(await readAudioSettings(),{bgm:10,se:25,voice:0});
  assert.equal(env.files.get("settings/audio_volumes.yaml"),"bgm: 10\nse: 25\nvoice: 0\n");
  assert.match(status.textContent,/保存しました/);
  const playing = {};
  currentAudio = {setVolumePercent:(kind, value) => { playing[kind] = value; }};
  await settings.loadSaved(currentAudio);
  fields.bgm.valueAsNumber = 70;
  listeners.get("input")({target:{name:"bgm",valueAsNumber:70}});
  assert.equal(playing.bgm,70);
  settings.discardDraft();
  assert.deepEqual(playing,{bgm:10,se:25,voice:0});
  assert.equal(fields.bgm.value,10);
  currentAudio = null;
  setRustCore(null);
  try {
    assert.deepEqual(await readAudioSettings(),{bgm:10,se:25,voice:0});
    await settings.loadSaved(null);
    assert.equal(fields.bgm.value,10);
  } finally { setRustCore(core); }
  await settings.loadSaved(null);
  env.files.delete("settings/audio_volumes.yaml");
  env.files.set("settings/audio_volumes.json", '{"bgm":10.0,"se":1e2,"voice":0}');
  assert.deepEqual(await readAudioSettings(),{bgm:10,se:100,voice:0});
  env.files.set("settings/audio_volumes.json", '{"bgm":1.00000000000000009,"se":100,"voice":0}');
  assert.deepEqual(await readAudioSettings(),{bgm:1,se:100,voice:0});
  env.files.set("settings/audio_volumes.json", '{"bgm":10.000000000000001,"se":100,"voice":0}');
  assert.equal(await readAudioSettings(),null);
  env.files.set("settings/audio_volumes.json", '{"bgm":10,"se":100.5,"voice":0}');
  assert.equal(await readAudioSettings(),null);
  env.files.set("settings/audio_volumes.json", '{"bgm":10,"se":25,"voice":0}');
  env.files.set("settings/audio_volumes.yaml", "bgm: 42\nse: 25 # volume\nvoice: 0\n");
  assert.deepEqual(await readAudioSettings(),{bgm:42,se:25,voice:0});
  env.files.set("settings/audio_volumes.yaml", "bgm: 42\nbgm: 30\nse: 25\nvoice: 0\n");
  assert.equal(await readAudioSettings(),null);
  env.files.set("settings/audio_volumes.yaml", "bgm: 42\nse: 25\nvoice: 0\n");
  await settings.loadSaved(null);
  const deletion = new LocalDeletion();
  const plan = await deletion.preview({categories:["settings"],assetPaths:[]});
  assert.equal((await deletion.execute(plan)).complete,true);
  await listeners.get("submit")({preventDefault(){}});
  assert.equal(await readAudioSettings(),null);
  assert.match(status.textContent,/保存できません/);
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

test("normal first startup does not publish an incomplete GameAssets inventory", async () => {
  const publication = {stored:1,total:2};
  const result = await prepareStartupGameData({
    firstConnection:true, hasSource:true, signal:new AbortController().signal, startupDownloadCancel:{hidden:false},
    files:[], gameAssets:{
      prepareCharacterFallback:async () => ({ok:true}),
      prepare:async () => ({ok:true,publication}),
    },
    onVerifiedInitial:() => assert.fail("Incomplete first acquisition cannot be adopted"),
    readScene:() => assert.fail("Incomplete first acquisition cannot open the title automatically"),
  });
  assert.deepEqual(result,{
    ok:false, setup:true, publication, failures:[], exception:undefined,
    startupCode:"INITIAL_GAME_DATA_INCOMPLETE",
    error:"初回準備に必要な配布ファイルの保存が完了していません。",
    startupMessage:"初回準備に必要な配布ファイルの保存が完了していません。",
  });
});

test("saved title diagnostics distinguish missing, damaged and invalid published Scenes", async () => {
  const {signal} = new AbortController();
  for (const [kind, startupCode] of [
    ["missing", "SCENE_DATA_MISSING"],
    ["corrupt", "SCENE_DATA_READ_FAILED"],
    ["invalid_published_data", "PUBLISHED_SCENE_INVALID"],
  ]) {
    const path = "assets/scene/title.json";
    const title = await checkSavedTitle((name, readSignal) => {
      assert.equal(name, "title");
      assert.equal(readSignal, signal);
      return {ok:false, kind, path};
    }, core, {}, signal);
    assert.equal(title.startupCode, startupCode);
    assert.equal(title.path, path);
  }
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

test("managed publication preflights user collisions and resumes a partial installation", async t => {
  const env = browser();
  t.after(() => env.restore());
  const control = await opfsDirectory(["cache", "game_assets"], true);
  const stage = await opfsDirectory(["cache", "game_assets", "fixture"], true);
  const bytes = Buffer.from("asset");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  env.files.set("cache/game_assets/fixture/" + sha256, bytes);
  const lastBytes = Buffer.from("other");
  const lastHash = createHash("sha256").update(lastBytes).digest("hex");
  const lastStagePath = "cache/game_assets/fixture/" + lastHash;
  const entries = [
    {path:"./assets/data/first.txt", kind:"repository_data", size_bytes:bytes.length, sha256},
    {path:"./assets/misc/last.txt", kind:"repository_data", size_bytes:lastBytes.length, sha256:lastHash},
  ];
  const marker = {source:{commit_sha:"a".repeat(40)}, revision:"b".repeat(64), unavailable:[]};
  env.files.set("assets/misc/last.txt", "user data");
  assert.equal((await publishVerifiedAssets(control, stage, marker, entries)).code, "MANAGED_ASSET_DESTINATION_CONFLICT");
  assert.equal(env.files.has("assets/data/first.txt"), false);
  assert.equal(env.files.get("assets/misc/last.txt"), "user data");
  env.files.delete("assets/misc/last.txt");
  env.files.set(lastStagePath,bytes);
  const mismatch = await publishVerifiedAssets(control, stage, marker, entries);
  assert.equal(mismatch.code,"MANAGED_ASSET_STAGE_MISMATCH");
  assert.equal(mismatch.path,entries[1].path);
  assert.equal(env.files.has("assets/data/first.txt"),false);
  assert.equal(env.files.has("cache/game_assets/materializing.json"),false);
  env.files.set(lastStagePath,lastBytes);
  const firstStagePath = "cache/game_assets/fixture/" + sha256;
  let reads = 0;
  env.readbacks.set(firstStagePath,() => ++reads === 1 ? bytes : lastBytes);
  const changedDuringCopy = await publishVerifiedAssets(control, stage, marker, entries);
  assert.equal(changedDuringCopy.code,"MANAGED_ASSET_STAGE_MISMATCH");
  assert.equal(changedDuringCopy.path,entries[0].path);
  assert.equal(env.files.has("assets/data/first.txt"),false);
  env.readbacks.delete(firstStagePath);
  env.failures.add("assets/misc/last.txt");
  await assert.rejects(publishVerifiedAssets(control, stage, marker, entries), /synthetic write failure/);
  assert.equal(env.files.has("cache/game_assets/candidate.json"), false);
  const interrupted = JSON.parse(env.files.get("cache/game_assets/materializing.json"));
  await verifyAssetWriterStopped(null,interrupted.operation_id);
  env.failures.clear();
  assert.equal((await publishVerifiedAssets(control, stage, marker, entries)).ok, true);
  assert.equal(env.files.has("cache/game_assets/materializing.json"), false);
  assert.equal(JSON.parse(env.files.get("cache/game_assets/candidate.json")).materialized, true);
});

test("active GameAssets inventory protects managed files from user imports and deletion", async t => {
  const env = browser();
  t.after(() => env.restore());
  const commit_sha = "a".repeat(40);
  const destination = "assets/images/example.png";
  const original = "synthetic original";
  const inventory = JSON.stringify({schema_version:1, files:[{
    kind:"repository_data", path:"./assets/images/Example.PNG", size_bytes:original.length,
    sha256:createHash("sha256").update(original).digest("hex"),
  }]});
  const revision = createHash("sha256").update(inventory).digest("hex");
  env.files.set("cache/game_assets/candidate.json", JSON.stringify({
    source:{schema_version:2, commit_sha, release_tag:null}, revision,
  }));
  env.files.set("cache/game_assets/" + commit_sha + "/" + revision + "/game_assets_manifest.json", inventory);
  env.files.set(destination, original);
  const sceneAssets = {
    assetImportDictionaryGeneration: async () => 3,
    importDictionary: async () => ({generationId:3,
      text:dictionaryFixture("images/example.png")}),
  };
  const file = Object.assign(new Blob(["fixture"]), {name:"example.png"});
  await withAssetImportJob(sceneAssets, await generation(), new AbortController().signal, async (_, plan) => {
    await assert.rejects(plan(file), {supportCode:"ASSET_IMPORT_MANAGED_PATH"});
  });
  await assert.rejects(new LocalDeletion().preview({categories:["assets"], assetPaths:[destination]}),
    {supportCode:"LOCAL_DELETION_CATEGORY_RETIRED"});
  assert.equal(env.files.get(destination), original);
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

test("asset overwrite approval expires when a destination changes", async t => {
  const env = browser();
  t.after(() => env.restore());
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable: true, value: async () => ({close() {}})});
  t.after(() => {
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const file = Object.assign(new Blob([png]), {name: "fixture.png"});
  const sceneAssets = {importDictionary: async () => ({
    generationId: 3,
    text: dictionaryFixture("images/fixture.png"),
  })};
  const destination = "assets/images/fixture.png";
  env.files.set(destination, "prior image");
  const options = {sceneAssets, file, deletionGeneration: await generation()};
  const proposed = await importSelectedAsset(options);
  assert.equal(proposed.status, "overwrite_confirmation_required");
  assert.equal(env.files.get(destination), "prior image");
  env.files.set(destination, "changed by another operation");
  await assert.rejects(importSelectedAsset({...options, confirmed: proposed.receipt}), /変更/);
  assert.equal(env.files.get(destination), "changed by another operation");

  env.files.delete(destination);
  env.writes.length = 0;
  const saved = await importSelectedAsset(options);
  assert.equal(saved.status, "dictionary_matched");
  assert.deepEqual(Buffer.from(env.files.get(destination)), png);
  assert.equal(env.writes.filter(path => path.startsWith("cache/temp/user_import/source-")).length, 1);
  assert.equal(env.writes.filter(path => path.endsWith("/staged")).length, 0);
  assert.equal(env.writes.filter(path => path === destination).length, 1);
  const verification = env.imports.get("asset_verification");
  const canonical = "./" + destination;
  assert.equal(verification.get(canonical).sha256, createHash("sha256").update(png).digest("hex"));
  env.files.delete(destination);
  verification.delete(canonical);
  env.failures.add("asset_verification:" + canonical);
  await assert.rejects(importSelectedAsset(options), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  assert.deepEqual(Buffer.from(env.files.get(destination)), png);
  assert.equal(verification.has(canonical), false);
  await assert.rejects(requireSettledAssetOperations(canonical), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  env.failures.delete("asset_verification:" + canonical);
  await recoverAssetOperations();
  await requireSettledAssetOperations(canonical);
  assert.equal(verification.get(canonical).original_filename, file.name);

  env.files.delete(destination);
  env.failures.add(destination);
  env.abortFailures.add(destination);
  const failure = {supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED", reason: "writer_stop_unconfirmed"};
  await assert.rejects(importSelectedAsset(options), failure);
  const interrupted = env.records.get("owner");
  assert.equal(interrupted.tickets[0].state, "issued");
  assert.equal(env.held.size, 0);
  await assert.rejects(recoverAssetOperations(), failure);
  const handover = env.records.get("owner");
  assert.ok(handover.writer_epoch > interrupted.writer_epoch);
  assert.equal(handover.state, "recovering");
  assert.deepEqual(handover.tickets, interrupted.tickets);
  await assert.rejects(recoverAssetOperations(), failure);
  assert.deepEqual(env.records.get("owner"), handover);
  await assert.rejects(repairActiveDictionaryGeneration(), failure);
  await assert.rejects(requireSettledAssetOperations("./" + destination), failure);
  await requireSettledAssetOperations("./assets/images/unrelated.png");
});

test("asset import uses one validated dictionary per extension and rejects a stale generation", async t => {
  const env = browser();
  t.after(() => env.restore());
  const file = Object.assign(new Blob(["fixture"]), {name: "EXAMPLE.PNG"});
  let reads = 0;
  let generationId = 3;
  const assets = {
    assetImportDictionaryGeneration: async () => generationId,
    importDictionary: async extension => {
      assert.equal(extension, "png");
      reads++;
      return {generationId, text: dictionaryFixture("images/example.png",
        ["images/variants.png","a".repeat(64)],["variants/variants.png","b".repeat(64)])};
    },
  };
  await withAssetImportJob(assets, await generation(), new AbortController().signal, async (importFile, plan, preflight) => {
    const unregistered = {name:"unregistered.png", size:file.size,
      slice:() => assert.fail("A file missing from the dictionary must not be hashed")};
    const [candidate, unmatched] = await Promise.all([preflight(file.name, file.size), plan(unregistered)]);
    assert.deepEqual(candidate, {
      status:"matched", paths:["images/example.png"], generationId:3, name:file.name, size:file.size,
    });
    assert.equal(unmatched.status, "unmatched");
    assert.equal(await preflight("variants.png", file.size), null);
    assert.equal(await preflight("unregistered.png", file.size), null);
    env.files.set("assets/images/example.png", "existing");
    assert.equal(await preflight(file.name, file.size), null);
    env.files.delete("assets/images/example.png");
    const first = await plan(file);
    assert.deepEqual(first.paths, ["images/example.png"]);
    assert.deepEqual(await plan(file), first);
    assert.equal(reads, 1);
    generationId++;
    await assert.rejects(importFile({file, plannedHash:first.hash}), {supportCode:"ASSET_IMPORT_DICTIONARY_CHANGED"});
    assert.equal(env.files.has("assets/images/example.png"), false);
  });
});

test("recovery import opens no unmatched files and directly saves new single-path bytes without validating their format", async t => {
  const env = browser();
  const savedState = globalThis.reorsgClientBuildState;
  const active = {id:9, active_revision:1, dictionary:{generation_id:3}};
  globalThis.reorsgClientBuildState = async () => ({active});
  t.after(() => {
    env.restore();
    globalThis.reorsgClientBuildState = savedState;
  });
  const index = new core.AssetImportIndex(dictionaryFixture("images/fixture.png"), "png");
  t.after(() => index.free());
  const dictionaries = {readDictionary:async () => ({index})};
  const signal = new AbortController().signal;
  const source = new Blob(["these bytes are not PNG"]);
  let reads = 0;
  let chunks = 0;
  const slice = source.slice.bind(source);
  source.slice = (...args) => { chunks++; return slice(...args); };
  const unmatched = await planRecoverySource({name:"absent.png", size:source.size,
    open:() => assert.fail("Unregistered file was opened")}, dictionaries, new Set(), signal);
  assert.equal(unmatched.status, "unmatched");
  const candidate = await planRecoverySource({name:"fixture.png", size:source.size, open:async () => {
    reads++;
    return source;
  }}, dictionaries, new Set(), signal);
  const destinations = importDestinations();
  await inspectRecoveryDestinations(await groupRecoveryDestinations([candidate], signal), destinations, signal);
  assert.equal(reads, 0);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [candidate], active, destinations, signal, () => {}, () => {}));
  assert.equal(reads, 1);
  assert.equal(chunks, 1);
  assert.equal(candidate.status, "new_saved");
  assert.deepEqual(env.writes, ["assets/images/fixture.png"]);
  assert.equal(Buffer.from(env.files.get("assets/images/fixture.png")).toString(), await source.text());
  assert.equal((await readAssetVerification("./assets/images/fixture.png")).sha256, "");
  assert.deepEqual(await pendingRecoveryImports(), []);

  const storyIndex = new core.AssetImportIndex(dictionaryFixture("adventure/AdvRedirectPage.html", "adventure/another.html"), "html");
  t.after(() => storyIndex.free());
  const storyDictionaries = {readDictionary:async extension => {
    assert.equal(extension,"html");
    return {index:storyIndex};
  }};
  const story = new Blob(["<!doctype html><title>Fixture</title>"]);
  const storySource = name => ({name, size:story.size, open:async () => story});
  assert.equal((await planRecoverySource(storySource("another.html"), storyDictionaries, new Set(), signal)).status,
    "unsupported_extension");
  const entry = await planRecoverySource(storySource("AdvRedirectPage.HTML"), storyDictionaries, new Set(), signal);
  assert.deepEqual(entry.paths,["./assets/adventure/AdvRedirectPage.html"]);
  await inspectRecoveryDestinations(await groupRecoveryDestinations([entry], signal), destinations, signal);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [entry], active, destinations, signal, () => {}, () => {}));
  assert.equal(await new Blob([env.files.get("assets/adventure/AdvRedirectPage.html")]).text(), await story.text());

  const groupedStory = new core.AssetImportIndex(dictionaryFixture(["adventure/grouped/AdvRedirectPage.html","a".repeat(64)], ["adventure/other/AdvRedirectPage.html","b".repeat(64)]), "html");
  t.after(() => groupedStory.free());
  const mismatched = await planRecoverySource(storySource("AdvRedirectPage.html"),
    {readDictionary:async () => ({index:groupedStory})}, new Set(), signal);
  assert.equal(mismatched.status, "hash_mismatch");
  assert.equal(mismatched.paths, undefined);
  assert.equal(env.files.has("assets/adventure/grouped/AdvRedirectPage.html"), false);

  const original = new Blob(["existing"]);
  const member = "./assets/images/existing.png";
  const added = "./assets/images/second.png";
  env.files.set(member.slice(2), original);
  let copies = 0;
  const broken = {size:source.size, writePaths:[member, added],
    previous:new Map([[member, original]]), async stream(_signal, use) {
      await use(new Uint8Array(await source.arrayBuffer()));
      if (++copies === 2) throw new Error("synthetic ZIP CRC mismatch");
    }};
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    [broken], active, destinations, signal, () => {}, items => assert.equal(items.length, 0)));
  assert.equal(broken.status, "failed");
  assert.equal(Buffer.from(env.files.get(member.slice(2))).toString(), "existing");
  assert.equal(env.files.has(added.slice(2)), false);
  assert.equal(await readAssetVerification(member), undefined);
  assert.deepEqual(await pendingRecoveryImports(), []);

  const interrupted = {schema_version:2, operation_id:1000, build_id:active.id,
    phase:"prepared", generation:active.dictionary.generation_id, revision:active.active_revision,
    items:[{size:source.size, hash:"", entries:[
      {destination_path:member, oldSize:original.size}, {destination_path:added, oldSize:null},
    ]}]};
  await persistRecoveryImport(interrupted);
  env.files.set(backupPath(interrupted, 0, 0).slice(2), original);
  env.files.set(member.slice(2), source);
  env.files.set(added.slice(2), source);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => recoverInterruptedImports(await pendingRecoveryImports()));
  assert.equal(Buffer.from(env.files.get(member.slice(2))).toString(), "existing");
  assert.equal(env.files.has(added.slice(2)), false);
  assert.deepEqual(await pendingRecoveryImports(), []);

  // Independent prepared items overlap, but a quota failure stops new assignments
  // and waits for every already-started writer before committing the batch.
  let inFlight = 0;
  let peak = 0;
  let attempted = 0;
  const candidates = Array.from({length:32}, (_, index) => ({size:1, status:"matched",
    writePaths:[`./assets/images/parallel/group-${index}.png`], previous:new Map(),
    async stream(_signal, use) {
      attempted++;
      peak = Math.max(peak, ++inFlight);
      try {
        if (index === 0) throw new DOMException("fixture quota", "QuotaExceededError");
        await new Promise(resolve => setTimeout(resolve, 10));
        await use(new Uint8Array([index]));
      } finally { inFlight--; }
    },
  }));
  let committed;
  await assert.rejects(withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    candidates, active, destinations, signal, () => {}, items => { committed = items; })),
    {name:"QuotaExceededError"});
  assert.ok(peak > 1 && peak <= 16);
  assert.ok(attempted <= 16);
  assert.equal(inFlight, 0);
  assert.equal(committed.length, attempted - 1);
  assert.equal(env.files.has("assets/images/parallel/group-0.png"), false);
  assert.deepEqual(await pendingRecoveryImports(), []);

  const controller = new AbortController();
  const staged = Array.from({length:32}, (_, index) => ({
    size:1, status:"matched", previous:new Map(),
    writePaths:[`./assets/images/parallel/verify-${index}.png`],
    async stream(_signal, use) { await use(new Uint8Array([index])); },
  }));
  staged[0].writePaths.push("./assets/images/parallel/verify-extra.png");
  let open = 0, verified = 0, checking = 0, peakChecking = 0, earlyChecks = 0;
  const phases = [];
  const observed = {...destinations, async locate(path, create) {
    const {directory, name} = await destinations.locate(path, create);
    if (!directory) return {directory, name};
    return {name, directory:{...directory, async getFileHandle(filename, options) {
      const handle = await directory.getFileHandle(filename, options);
      return {...handle, async createWritable() {
        const writer = await handle.createWritable();
        open++;
        return {...writer, async close() {
          if (filename === "verify-extra.png") {
            controller.abort();
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          await writer.close();
          open--;
        }, async abort() { await writer.abort(); open--; }};
      }, async getFile() {
        if (open !== 0) earlyChecks++;
        verified++;
        peakChecking = Math.max(peakChecking, ++checking);
        try {
          await new Promise(resolve => setTimeout(resolve, 5));
          if (filename === "verify-extra.png") return new Blob([]);
          return await handle.getFile();
        } finally { checking--; }
      }};
    }}};
  }};
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => placeRecoveryBatch(
    staged, active, observed, controller.signal, () => {}, items => { committed = items; },
    (task, detail) => { if (detail.phaseStart) phases.push(task); }));
  assert.equal(open, 0);
  assert.equal(earlyChecks, 0);
  assert.ok(verified > 1 && verified < 33);
  assert.ok(peakChecking > 1 && peakChecking <= 16);
  assert.deepEqual(phases, ["素材を書き込み中", "保存結果を確認しています"]);
  assert.ok(committed.length > 0 && committed.length < staged.length);
  assert.equal(committed.length, verified - 2);
  assert.equal(env.files.has("assets/images/parallel/verify-0.png"), false);
  assert.equal(env.files.has("assets/images/parallel/verify-extra.png"), false);
  assert.deepEqual(await pendingRecoveryImports(), []);
});

test("multi-path import preserves matching bytes while verifying every destination", async t => {
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const hash = createHash("sha256").update(png).digest("hex");
  const file = Object.assign(new Blob([png]), {name:"fixture.png"});
  const existing = "images/existing/fixture.png";
  const added = "images/new/fixture.png";
  const text = dictionaryFixture([existing,hash], [added,hash]);
  const sceneAssets = {importDictionary:async () => ({generationId:3, text})};
  env.files.set("assets/" + existing, png);
  const options = {sceneAssets, file, deletionGeneration:await generation()};
  assert.equal((await importSelectedAsset(options)).status, "dictionary_matched");
  assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + added]);
  assert.equal(env.writes.some(path => path.includes("/backup/")), false);
  for (const path of [existing, added]) {
    assert.deepEqual(Buffer.from(env.files.get("assets/" + path)), png);
    assert.equal(env.imports.get("asset_verification").get("./assets/" + path).sha256, hash);
  }
  env.writes.length = 0;
  assert.equal((await importSelectedAsset(options)).status, "unchanged");
  assert.equal(env.writes.some(path => path.startsWith("assets/")), false);
});

test("import enumeration reserves IDs and remains incomplete until all source indices are registered", async t => {
  const env = browser();
  t.after(() => env.restore());
  const job = await createImportJob("folder", "fixture", "copy", "immediate");
  const source = {name:"fixture.png", path:"nested/fixture.png", size:12};
  const append = (index, attempt = 1) => appendImportItems(job.job_id, attempt, index, [source]);
  const finish = count => completeImportEnumeration(job.job_id, 1, count, 3);
  assert.equal(job.enumeration_complete, false);
  await assert.rejects(append(1));
  await assert.rejects(append(0, 2));
  const [first] = await append(0);
  assert.equal(first.state, "unread");
  assert.equal(first.read_complete, false);
  await assert.rejects(finish(2));
  await assert.rejects(append(0));
  const [last] = await append(1);
  assert.equal(last.import_id, first.import_id + 1);
  const completed = await finish(2);
  assert.equal(completed.enumeration_complete, true);
  assert.equal(completed.excluded_count, 3);
  await assert.rejects(append(2));

  const placement = {
    operationId: 2, jobId: job.job_id, attemptId: 1, generationId: 3,
    placements: [
      {importId:first.import_id, path:"./assets/images/first.png", size:12, approvedAt:42},
      {importId:last.import_id, path:"./assets/images/last.png", size:12, approvedAt:42},
    ],
  };
  await assert.rejects(prepareDirectImportBatch({...placement, attemptId:2}));
  const prepared = await prepareDirectImportBatch(placement);
  assert.equal(prepared.phase, "prepared");
  const items = env.imports.get("asset_import_items");
  assert.equal(items.get(first.import_id).operation_id, 2);
  assert.equal(items.get(last.import_id).state, "placing");
  const outcomes = [{importId:first.import_id, result:"new_saved"}, {importId:last.import_id, result:null}];
  await assert.rejects(commitDirectImportBatch(2, 1, outcomes));
  assert.equal(items.get(first.import_id).state, "placing");
  assert.equal(env.imports.get("asset_import_batches").get(2).phase, "prepared");
  outcomes[0].sha256 = "b".repeat(64);
  const committed = await commitDirectImportBatch(2, 1, outcomes);
  assert.equal(committed.phase, "committed");
  assert.equal(items.get(first.import_id).read_complete, true);
  assert.equal(items.get(first.import_id).content_sha256, outcomes[0].sha256);
  assert.deepEqual(items.get(last.import_id), last);
  await assert.rejects(commitDirectImportBatch(2, 1, outcomes));
});

function zip64Fixture(local, central, count, comment = "") {
  const directoryOffset = local.reduce((size, part) => size + part.length, 0);
  const directorySize = central.reduce((size, part) => size + part.length, 0);
  const end64 = Buffer.alloc(56);
  end64.writeUInt32LE(0x06064b50);
  end64.writeBigUInt64LE(44n, 4);
  end64.writeBigUInt64LE(BigInt(count), 24);
  end64.writeBigUInt64LE(BigInt(count), 32);
  end64.writeBigUInt64LE(BigInt(directorySize), 40);
  end64.writeBigUInt64LE(BigInt(directoryOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(directoryOffset + directorySize), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return new Blob([...local, ...central, end64, locator, end, comment]);
}

test("user ZIP accepts a nested ZIP64 entry with a descriptor and validates exact names and CRC", async t => {
  function archive(name, crc = 0x3610a686, stored = null, descriptorCrc = crc) {
    const compressed = stored ?? deflateRawSync("hello");
    const uncompressed = stored?.length ?? 5;
    const method = stored ? 0 : 8;
    const extra = Buffer.alloc(20);
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(uncompressed), 4);
    extra.writeBigUInt64LE(BigInt(compressed.length), 12);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(45, 4);
    local.writeUInt16LE(8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0xffffffff, 18);
    local.writeUInt32LE(0xffffffff, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const descriptor = Buffer.alloc(24);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(descriptorCrc, 4);
    descriptor.writeBigUInt64LE(BigInt(compressed.length), 8);
    descriptor.writeBigUInt64LE(BigInt(uncompressed), 16);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(45, 6);
    central.writeUInt16LE(8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(0xffffffff, 20);
    central.writeUInt32LE(0xffffffff, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    return zip64Fixture([local, name, extra, compressed, descriptor], [central, name, extra], 1, "comment");
  }

  const name = Buffer.from([0x82, ...Buffer.from("/fixture.png")]);
  const source = archive(name);
  const [location] = await readZipEntries(source);
  assert.equal(location.entry.path, "é/fixture.png");
  const output = [];
  await streamZipEntry(source, location, undefined, chunk => output.push(chunk));
  assert.equal(Buffer.concat(output).toString(), "hello");
  await assert.rejects(readZipEntries(archive(Buffer.from("../fixture.png"))), /Unsafe ZIP entry path/);
  const damaged = archive(name, 0);
  const [damagedEntry] = await readZipEntries(damaged);
  await assert.rejects(streamZipEntry(damaged, damagedEntry, undefined, () => {}), /CRC32 mismatch/);

  const stored = Buffer.alloc(16 * 1024 * 1024);
  const sparse = archive(name, 0, stored);
  let sparseBytes = 0;
  const [sparseEntry] = await readZipEntries({size:sparse.size, slice(start, finish) {
    sparseBytes += finish - start;
    return sparse.slice(start, finish);
  }});
  assert.equal(sparseEntry.entry.compressed, stored.length);
  assert.ok(sparseBytes < 1024 * 1024, "The isolated payload should not be read during inspection");
  await assert.rejects(readZipEntries(archive(name, 0, stored, 1)), /Invalid ZIP data descriptor/);

  // Exercise the actual inspection read count across central and local window boundaries.
  // The entries are synthetic Stored records; payload CRC is checked only when extracted.
  const count = 70_000;
  const prefix = "fixtures/" + "a".repeat(70) + "/";
  const nameSize = prefix.length + 5 + ".png".length;
  const payloadSize = 128;
  const payloadCrc = 0xc2a8fa9d; // CRC32 of 128 zero bytes.
  const localSize = 30 + nameSize + payloadSize;
  const centralSize = 46 + nameSize;
  const localBytes = Buffer.alloc(localSize * count);
  const centralBytes = Buffer.alloc(centralSize * count);
  for (let index = 0; index < count; index++) {
    const name = prefix + String(index).padStart(5, "0") + ".png";
    const local = index * localSize;
    const central = (count - index - 1) * centralSize;
    localBytes.writeUInt32LE(0x04034b50, local);
    localBytes.writeUInt32LE(payloadCrc, local + 14);
    localBytes.writeUInt32LE(payloadSize, local + 18);
    localBytes.writeUInt32LE(payloadSize, local + 22);
    localBytes.writeUInt16LE(nameSize, local + 26);
    localBytes.write(name, local + 30);
    centralBytes.writeUInt32LE(0x02014b50, central);
    centralBytes.writeUInt32LE(payloadCrc, central + 16);
    centralBytes.writeUInt32LE(payloadSize, central + 20);
    centralBytes.writeUInt32LE(payloadSize, central + 24);
    centralBytes.writeUInt16LE(nameSize, central + 28);
    centralBytes.writeUInt32LE(local, central + 42);
    centralBytes.write(name, central + 46);
  }
  const large = zip64Fixture([localBytes], [centralBytes], count);
  let reads = 0;
  let largestRead = 0;
  const started = performance.now();
  const locations = await readZipEntries({size:large.size, slice(start, finish) {
    reads++;
    largestRead = Math.max(largestRead, finish - start);
    return large.slice(start, finish);
  }});
  assert.equal(locations.length, count);
  assert.equal(locations[0].entry.path, prefix + "00000.png");
  assert.equal(locations.at(-1).dataOffset, (count - 1) * localSize + 30 + nameSize);
  assert.ok(reads < 100, `70,000 entries required ${reads} Blob reads`);
  assert.ok(largestRead <= 8 * 1024 * 1024);
  t.diagnostic(`${count} entries: ${reads} Blob reads in ${Math.round(performance.now() - started)} ms`);
  const payloadSource = {size:large.size, slice(start, finish) {
    reads++;
    return large.slice(start, finish);
  }};
  const cached = createZipReader(core, {payloadArchive:payloadSource});
  reads = 0;
  const crossing = locations.findIndex(location =>
    location.dataOffset < 4 * 1024 * 1024 && location.dataOffset + payloadSize > 4 * 1024 * 1024);
  const selected = [...locations.slice(0, 128), ...locations.slice(crossing - 8, crossing + 8)];
  await Promise.all(selected.map(async location => {
    let total = 0;
    await cached.streamZipEntry(payloadSource, location, undefined, bytes => {
      assert.ok(bytes.every(byte => byte === 0));
      total += bytes.length;
    });
    assert.equal(total, payloadSize);
  }));
  assert.equal(reads, 2, "Nearby payloads should share each aligned ZIP read");
});

test("file and ZIP direct placement write once and reject invalid format or CRC", async t => {
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const files = [
    Object.assign(new Blob([png]), {name:"valid.png"}),
    Object.assign(new Blob(["malformed"]), {name:"invalid.png"}),
  ];
  const signal = new AbortController().signal;
  const assets = {
    assetImportDictionaryGeneration: async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture(...files.map(file => "images/" + file.name))}),
  };
  const outcomes = [];
  await withAssetImportJob(assets, await generation(), signal, async (_importFile, _plan, preflight, place) => {
    const entries = [];
    for (const file of files) entries.push({
      source:{name:file.name, path:file.name, size:file.size, useFile:use => use(file)},
      result:await preflight(file.name, file.size),
    });
    await importDirectFiles({sourceKind:"folder", label:"fixture", move:false, entries,
      excludedCount:0, signal, place, onResult:(_source, outcome) => outcomes.push(outcome)});
  });
  assert.deepEqual(outcomes.map(outcome => outcome.result), ["new_saved", "failed"]);
  assert.deepEqual(Buffer.from(env.files.get("assets/images/valid.png")), png);
  assert.equal(env.files.has("assets/images/invalid.png"), false);
  assert.deepEqual(env.writes, ["assets/images/valid.png", "assets/images/invalid.png"]);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
  assert.equal(env.imports.get("asset_import_jobs").get(1).status, "completed_with_issues");
  assert.equal(env.imports.get("asset_import_items").get(outcomes[0].importId).content_sha256,
    createHash("sha256").update(png).digest("hex"));
  const sceneAssets = new SceneAssets();
  sceneAssets.canonicalAssetPath = async path => path;
  const path = "./assets/images/valid.png";
  const original = env.files.get(path.slice(2));
  assert.equal((await sceneAssets.bytes(path)).hash, outcomes[0].sha256);
  const cancelledRead = new AbortController();
  const interrupted = new SceneAssets({onUnavailableAsset:() =>
    assert.fail("Cancellation must not mark a material as unavailable")});
  interrupted.canonicalAssetPath = async path => path;
  interrupted.readFile = async () => ({
    size:original.length,
    slice:() => ({async arrayBuffer() {
      cancelledRead.abort();
      return new Blob([original]).arrayBuffer();
    }}),
  });
  await assert.rejects(interrupted.file(path, {signal:cancelledRead.signal}), {name:"AbortError"});
  assert.equal(cancelledRead.signal.aborted, true);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  env.files.set(path.slice(2), changed);
  await assert.rejects(sceneAssets.file(path), {supportCode:"ASSET_LOCAL_HASH_MISMATCH"});
  env.files.set(path.slice(2), original);

  const names = ["zip-valid.png", "zip-bad-crc.png"];
  const deflated = deflateRawSync(png);
  const archive = new Blob([deflated, deflated]);
  const archiveDictionary = dictionaryFixture(...names.map(name => "images/" + name));
  const archiveAssets = {...assets,
    importDictionary:async () => ({generationId:3, text:archiveDictionary})};
  const zipOutcomes = [];
  env.writes.length = 0;
  await withAssetImportJob(archiveAssets, await generation(), signal, async (_importFile, _plan, preflight, place) => {
    const entries = [];
    for (const [index, name] of names.entries()) {
      const location = {entry:{method:8, compressed:deflated.length, uncompressed:png.length,
        crc:index === 0 ? 0x1077db32 : 0}, dataOffset:index * deflated.length};
      entries.push({source:{
        name, path:"fixture/" + name, size:png.length,
        useFile:() => assert.fail("Direct ZIP import must not stage an extracted File"),
        openDirect:() => ({name, size:png.length, streamChunks:(signal, use) => streamZipEntry(archive, location, signal, use)}),
      }, result:await preflight(name, png.length)});
    }
    await importDirectFiles({sourceKind:"zip", label:"fixture.zip", move:false, entries, excludedCount:0,
      signal, place, onResult:(_source, outcome) => zipOutcomes.push(outcome)});
  });
  assert.deepEqual(zipOutcomes.map(({result, reason}) => [result, reason]),
    [["new_saved", undefined], ["failed", "ASSET_IMPORT_ZIP_ENTRY_INVALID"]]);
  assert.deepEqual(env.writes, ["assets/images/zip-valid.png"]);
  assert.deepEqual(Buffer.from(env.files.get("assets/images/zip-valid.png")), png);
  assert.equal(env.files.has("assets/images/zip-bad-crc.png"), false);

  const staged = [];
  const stageSources = files.map(file => ({name:file.name, path:"stage/" + file.name, size:file.size, useFile:use => use(file)}));
  await withAssetImportJob(assets, await generation(), signal, async () => stageImportFiles({
    sourceKind:"folder", label:"stage", sources:stageSources, excludedCount:0, signal,
    onResult:(_source, outcome) => staged.push(outcome),
  }));
  assert.deepEqual(staged.map(outcome => outcome.state), ["ready", "failed"]);
  const payload = `cache/temp/asset_import/${staged[0].importId}/payload`;
  assert.deepEqual(Buffer.from(env.files.get(payload)), png);
  assert.equal(env.files.has(payload + ".part"), false);
  assert.equal(deletionPolicy("category", payload, []), null);
  assert.equal(deletionPolicy("category", "cache/temp/user_import/source-1", []), null);
  await recoverAssetOperations();
  assert.equal(env.files.has(payload), true);
  const [waiting] = await listWaitingImportJobs();
  assert.equal(waiting.status, "awaiting_placement");
  assert.equal(waiting.ready, 1);
  const placedPath = "images/from-queue/" + files[0].name;
  const otherPath = "images/other-queue/" + files[0].name;
  const changedDictionary = {
    assetImportDictionaryGeneration:async () => 4,
    importDictionary:async () => ({generationId:4, text:dictionaryFixture([otherPath,staged[0].sha256],[placedPath,staged[0].sha256])}),
  };
  env.files.set("assets/" + otherPath, "existing data");
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    const placements = [];
    const options = {id:waiting.id, attemptId:waiting.attemptId, signal, readyPlan, place,
      onProgress:(_total, _read, placed) => placements.push(placed),
      onResult:(_source, outcome) => assert.equal(outcome.result, "new_saved")};
    assert.deepEqual(await placeReadyImports(options), {placed:0, waiting:1, complete:false});
    assert.equal(env.files.has("assets/" + placedPath), false);
    assert.equal(env.files.get("assets/" + otherPath), "existing data");
    env.files.set("assets/" + otherPath, png);
    env.writes.length = 0;
    const results = await placeReadyImports(options);
    assert.deepEqual(results, {placed:1, waiting:0, complete:false});
    assert.deepEqual(placements, [0, 0, 1]);
    assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + placedPath]);
  });
  assert.deepEqual(Buffer.from(env.files.get("assets/" + placedPath)), png);
  assert.deepEqual(Buffer.from(env.files.get("assets/" + otherPath)), png);
  assert.equal(env.files.has(payload), false);
  assert.equal(env.imports.get("asset_import_items").get(staged[0].importId).result, "new_saved");
  assert.equal(env.imports.get("asset_verification").get("./assets/" + placedPath).dictionary_generation_id, 4);
  assert.equal(env.imports.get("asset_verification").get("./assets/" + otherPath).candidate_group_sha256, staged[0].sha256);
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"repeat", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const [repeat] = await listWaitingImportJobs();
    env.writes.length = 0;
    const progress = [];
    const result = await placeReadyImports({id:repeat.id, attemptId:repeat.attemptId, signal, readyPlan, place,
      onResult:(_source, outcome) => assert.equal(outcome.result, "identical"),
      onProgress:(...counts) => progress.push(counts)});
    assert.deepEqual(result, {placed:1, waiting:0, complete:true});
    assert.deepEqual(progress, [[1, 1, 0], [1, 1, 1]]);
    assert.deepEqual(env.writes, []);
  });
  const previous = "older contents";
  env.files.set("assets/" + otherPath, previous);
  env.files.set("config.cnf", "allow_user_asset_override: true\n");
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"replace", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const [queued] = await listWaitingImportJobs();
    const options = {id:queued.id, attemptId:queued.attemptId, signal, readyPlan, place,
      onResult:(_source, result) => assert.equal(result.result, "overwritten")};
    assert.deepEqual(await placeReadyImports(options), {placed:0, waiting:1, complete:false});
    assert.equal(env.files.get("assets/" + otherPath), previous);
    env.writes.length = 0;
    const result = await placeReadyImports({...options, approveOverwrite(_name, receipt) {
      assert.deepEqual(receipt.previous, [["./assets/" + otherPath,
        createHash("sha256").update(previous).digest("hex"), previous.length]]);
      return true;
    }});
    assert.deepEqual(result, {placed:1, waiting:0, complete:true});
    assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")), ["assets/" + otherPath]);
    assert.ok(env.writes.some(path => path.includes("/backup/")));
    assert.equal([...env.files.keys()].some(path => path.includes("/backup/")), false);
    assert.notEqual(env.removed.find(path => /^cache\/temp\/asset_ops\/\d+$/.test(path)), undefined);
    assert.deepEqual(Buffer.from(env.files.get("assets/" + otherPath)), png);
  });

  const moveTargets = ["move","copy","recover-move"].map(directory => "images/" + directory + "/" + files[0].name);
  for (const [index, path] of moveTargets.entries()) {
    const moveAssets = {assetImportDictionaryGeneration:async () => 5, importDictionary:async () => ({
      generationId:5, text:dictionaryFixture(path),
    })};
    let payloadPath;
    await withAssetImportJob(moveAssets, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
      await stageImportFiles({sourceKind:"file", label:"move", sources:[stageSources[0]], excludedCount:0, signal,
        onResult:(_source, outcome) => { payloadPath = `cache/temp/asset_import/${outcome.importId}/payload`; }});
      const [job] = await listWaitingImportJobs();
      env.movePaths.add(payloadPath);
      if (index === 1) env.refusedMoves.add(payloadPath);
      if (index === 2) env.failures.add("asset_verification:./assets/" + path);
      env.writes.length = 0;
      const placement = placeReadyImports({id:job.id, attemptId:job.attemptId, signal, readyPlan, place,
        onResult:(_source, outcome) => assert.equal(outcome.result, "new_saved")});
      if (index === 2) await assert.rejects(placement, {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
      else assert.deepEqual(await placement, {placed:1, waiting:0, complete:true});
      assert.deepEqual(env.writes, index === 1 ? ["assets/" + path] : []);
      assert.equal(env.files.has(payloadPath), false);
      assert.deepEqual(Buffer.from(env.files.get("assets/" + path)), png);
    });
    if (index === 2) {
      env.failures.delete("asset_verification:./assets/" + path);
      await recoverAssetOperations(moveAssets);
      assert.equal(env.files.has("assets/" + path), false);
      assert.deepEqual(Buffer.from(env.files.get(payloadPath)), png);
    }
  }

  const previousPng = Buffer.concat([png, Buffer.from([0])]);
  const paths = [otherPath, placedPath].map(path => "assets/" + path);
  for (const path of paths) env.files.set(path, previousPng);
  const interruptedCommit = "asset_verification:./" + paths[0];
  await withAssetImportJob(changedDictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    await stageImportFiles({sourceKind:"file", label:"restore alternate backup", sources:[stageSources[0]],
      excludedCount:0, signal, onResult:() => {}});
    const queued = (await listWaitingImportJobs()).find(job => job.label === "restore alternate backup");
    env.failures.add(interruptedCommit);
    await assert.rejects(placeReadyImports({id:queued.id, attemptId:queued.attemptId, signal, place, readyPlan,
      approveOverwrite:() => true, onResult:() => assert.fail("The interrupted placement cannot report success")}),
    {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  });
  env.failures.delete(interruptedCommit);
  const [batch] = env.imports.get("asset_import_batches").values();
  assert.equal(batch.phase, "prepared");
  const [damaged, retained] = batch.items[0].entries.map(entry => entry.backup_path.slice(2));
  const evidence = damaged.replace("/asset_ops/", "/asset_repair/").replace("/backup/", "/backup-evidence/");
  assert.ok(env.files.has(damaged));
  env.files.set(damaged, "damaged previous backup");
  assert.deepEqual(Buffer.from(env.files.get(retained)), previousPng);
  await recoverAssetOperations(changedDictionary);
  for (const path of paths) assert.deepEqual(Buffer.from(env.files.get(path)), previousPng);
  assert.equal(await new Blob([env.files.get(evidence)]).text(), "damaged previous backup");
  assert.equal(env.files.has(damaged), false);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
});

test("a selected failed placement retries a verified payload without rereading its source", async t => {
  const env = browser();
  t.after(() => env.restore());
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true,
    value:async () => ({width:1, height:1, close() {}})});
  t.after(() => decoder ? Object.defineProperty(globalThis, "createImageBitmap", decoder) : delete globalThis.createImageBitmap);
  const name = "retry.png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const file = Object.assign(new Blob([png]), {name});
  const source = {name, path:name, size:file.size, useFile:use => use(file)};
  const signal = new AbortController().signal;
  const assets = {assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture("images/retry.png")})};
  await withAssetImportJob(assets, await generation(), signal, () => stageImportFiles({
    sourceKind:"file", label:"retry fixture", sources:[source], excludedCount:0, signal, onResult() {},
  }));
  const [queued] = await listWaitingImportJobs();
  const items = env.imports.get("asset_import_items");
  const [item] = items.values();
  items.set(item.import_id, {...item, state:"finished", result:"failed", reason:"write_failed"});
  const jobs = env.imports.get("asset_import_jobs");
  jobs.set(queued.id, {...jobs.get(queued.id), status:"completed_with_issues"});
  const [retry] = await listWaitingImportJobs();
  assert.equal(retry.retryable, 1);
  const payload = `cache/temp/asset_import/${item.import_id}/payload`;
  env.files.set(payload, "damaged contents");
  await assert.rejects(placeWaitingAssetJob(assets, retry, [item.import_id], {signal, retry:true}),
    {supportCode:"ASSET_PAYLOAD_INVALID"});
  assert.equal(items.get(item.import_id).result, "failed");
  env.files.set(payload, png);
  const placed = await placeWaitingAssetJob(assets, retry, [item.import_id], {signal, retry:true});
  assert.deepEqual(placed, {placed:1, waiting:0, complete:true, failed:0});
  assert.deepEqual(Buffer.from(env.files.get("assets/images/retry.png")), png);
  assert.equal(items.get(item.import_id).result, "new_saved");
  await withAssetImportJob(assets, await generation(), signal, () => stageImportFiles({
    sourceKind:"file", label:"external retry", sources:[source], excludedCount:0, signal, onResult() {},
  }));
  const [external] = await listWaitingImportJobs();
  const failed = [...items.values()].find(record => record.job_id === external.id);
  items.set(failed.import_id, {...failed, state:"finished", result:"failed", reason:"read_failed",
    read_complete:false, content_sha256:null});
  env.files.delete(`cache/temp/asset_import/${failed.import_id}/payload`);
  jobs.set(external.id, {...jobs.get(external.id), status:"completed_with_issues"});
  assert.equal((await listWaitingImportJobs())[0].sourceRetry, 1);
  const options = {id:external.id, attemptId:external.attemptId, sourceKind:"file", label:"external retry",
    move:false, retryIds:[failed.import_id], signal, onResult() {}};
  await withAssetImportJob(assets, await generation(), signal, async () => {
    await assert.rejects(resumeImportFiles({...options, sources:[{...source, size:source.size + 1}]}),
      {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
    assert.equal(items.get(failed.import_id).state, "finished");
    assert.deepEqual(await resumeImportFiles({...options, sources:[source]}),
      {ready:true, hasIssues:false, remainingUnread:false});
  });
  assert.equal(items.get(failed.import_id).state, "ready");
  assert.equal(items.get(item.import_id).result, "new_saved");
});

test("startup rolls back an uncommitted direct batch only with matching stop evidence", async t => {
  const env = browser();
  t.after(() => env.restore());
  const path = "./assets/images/unfinished.png";
  const source = {name:"unfinished.png", path:"unfinished.png", size:12};
  const job = await createImportJob("file", "fixture", "copy", "immediate");
  const [item] = await appendImportItems(job.job_id, 1, 0, [source]);
  await completeImportEnumeration(job.job_id, 1, 1, 0);
  const batch = await prepareDirectImportBatch({
    operationId:2, jobId:job.job_id, attemptId:1, generationId:3,
    placements:[{importId:item.import_id, path, size:12, approvedAt:42}],
  });
  const dictionaries = {importDictionary:async () => ({generationId:3, text:dictionaryFixture(path.slice("./assets/".length))})};
  env.files.set(path.slice(2), "partial data");
  await assert.rejects(recoverAssetOperations(dictionaries), {reason:"writer_stop_unconfirmed"});
  assert.equal(env.files.has(path.slice(2)), true);
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => trackDestinationWrites(batch.operation_id, [path], async () => {}, job));
  await assert.rejects(requireSettledAssetOperations(path), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  await recoverAssetOperations(dictionaries);
  assert.equal(env.files.has(path.slice(2)), false);
  assert.equal(env.imports.get("asset_import_batches").size, 0);
  assert.deepEqual(env.imports.get("asset_import_items").get(item.import_id), item);
  assert.deepEqual(await listWaitingImportJobs(), [{
    id:job.job_id, label:"fixture", status:"paused", enumerated:true, unread:1, ready:0, finished:0,
    attemptId:1, sourceKind:"file", move:false, placementMode:"immediate",
    read:0, readyBytes:0, placed:0, issues:0, retryable:0, sourceRetry:0,
  }]);
  await recoverAssetOperations(dictionaries);
  const input = Object.assign(new Blob(["invalid data"]), {name:source.name});
  const signal = new AbortController().signal;
  const assets = {...dictionaries, assetImportDictionaryGeneration:async () => 3};
  await withAssetImportJob(assets, await generation(), signal, async (_importFile, plan, preflight, place) => {
    const options = {id:job.job_id, attemptId:1, sourceKind:"file", move:false, signal, plan, preflight, place,
      onResult:(_source, outcome) => assert.equal(outcome.result, "failed")};
    const selected = {...source, useFile: use => use(input)};
    await assert.rejects(resumeImportFiles({...options, sources:[{...selected, size:13}]}));
    assert.equal(env.imports.get("asset_import_jobs").get(job.job_id).attempt_id, 1);
    assert.deepEqual(await resumeImportFiles({...options, sources:[selected]}),
      {ready:false, hasIssues:true, remainingUnread:false});
    assert.equal(env.imports.get("asset_import_jobs").get(job.job_id).attempt_id, 2);
    assert.equal(env.imports.get("asset_import_items").get(item.import_id).result, "failed");
    await assert.rejects(resumeImportFiles({...options, sources:[selected]}));
  });
});

test("resuming an incomplete enumeration retains IDs and registers newly found input", async t => {
  const env = browser();
  t.after(() => env.restore());
  const job = await createImportJob("folder", "fixture", "copy", "immediate");
  const sources = ["first.png", "second.png", "skip.txt"].map(name => {
    const file = Object.assign(new Blob(["invalid data"]), {name});
    return {name, path:"fixture/" + name, size:file.size, useFile:use => use(file)};
  });
  const [first] = await appendImportItems(job.job_id, 1, 0, [sources[0]]);
  await recoverAssetOperations();
  const text = dictionaryFixture(...sources.slice(0, 2).map(({name}) => "images/" + name));
  const assets = {assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text})};
  const signal = new AbortController().signal;
  const outcomes = [];
  await withAssetImportJob(assets, await generation(), signal, async (_file, plan, preflight, place) => {
    const resume = {id:job.job_id, attemptId:1, sourceKind:"folder", label:"fixture", move:false,
      sources, signal, plan, preflight, place,
      onTotal:count => assert.equal(count, 2), onResult:(_source, result) => outcomes.push(result)};
    await assert.rejects(resumeImportFiles({...resume, label:"another-folder"}));
    assert.equal(env.imports.get("asset_import_items").size, 1);
    await resumeImportFiles(resume);
  });
  const recorded = env.imports.get("asset_import_jobs").get(job.job_id);
  assert.equal(recorded.attempt_id, 2);
  assert.equal(recorded.excluded_count, 1);
  assert.equal(recorded.enumeration_complete, true);
  assert.deepEqual(outcomes.map(outcome => outcome.importId), [first.import_id, first.import_id + 1]);
  assert.deepEqual(outcomes.map(outcome => outcome.result), ["failed", "failed"]);
});

async function checkCommittedImportRepair(t, provideFile) {
  const mixed = provideFile === "mixed";
  const localDamaged = provideFile === "local-damaged";
  if (localDamaged) provideFile = false;
  const damaged = provideFile === "damaged";
  const env = browser();
  const decoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", {configurable:true, value:async () => ({close() {}})});
  t.after(() => {
    env.restore();
    if (decoder) Object.defineProperty(globalThis, "createImageBitmap", decoder);
    else delete globalThis.createImageBitmap;
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const sources = ["first.png", "last.png"].map(name => {
    const file = Object.assign(new Blob([png]), {name});
    return {name, path:"fixture/" + name, size:file.size, useFile:use => use(file)};
  });
  const job = await createImportJob("folder", "fixture", "copy", "stage_only");
  const [first, last] = await appendImportItems(job.job_id, 1, 0, sources);
  await completeImportEnumeration(job.job_id, 1, 2, 0);
  const signal = new AbortController().signal;
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => stageImportPayloads(job, [{item:first, source:sources[0]}], signal));
  assert.deepEqual(env.writes.filter(path => path.includes(`/asset_import/${first.import_id}/`)),
    [`cache/temp/asset_import/${first.import_id}/payload`]);
  await recoverAssetOperations();
  env.writes.length = 0;
  const store = env.imports.get("asset_import_items");
  const firstRecorded = structuredClone(store.get(first.import_id));
  const results = [];
  const assets = {assetImportDictionaryGeneration:async () => null};
  const resumed = await withAssetImportJob(assets, await generation(), signal, () => resumeImportFiles({
    id:job.job_id, attemptId:1, sourceKind:"folder", label:"fixture", move:false,
    sources:[sources[1]], signal, onResult:(_source, outcome) => results.push(outcome),
    onTotal:(total, counts) => {
      assert.equal(total, 2);
      assert.deepEqual(counts, {finished:0, ready:1, read:1, placed:0});
    },
  }));
  assert.deepEqual(resumed, {ready:true, hasIssues:false, remainingUnread:false});
  assert.deepEqual(results.map(result => [result.importId, result.state]), [[last.import_id, "ready"]]);
  assert.deepEqual(store.get(first.import_id), firstRecorded);
  assert.equal(env.writes.some(path => path.includes(`/${first.import_id}/`)), false);
  const [waiting] = await listWaitingImportJobs();
  assert.equal(waiting.attemptId, 2);
  assert.equal(waiting.status, "awaiting_placement");
  assert.equal(waiting.ready, 2);
  assert.equal(waiting.read, 2);
  assert.equal(waiting.readyBytes, sources[0].size + sources[1].size);
  assert.equal(waiting.placed, 0);
  assert.equal(waiting.issues, 0);
  const dictionary = {
    assetImportDictionaryGeneration:async () => 3,
    importDictionary:async () => ({generationId:3, text:dictionaryFixture("images/first.png",
      ["images/last.png",createHash("sha256").update(png).digest("hex")],
      ["images/replica/last.png",createHash("sha256").update(png).digest("hex")])}),
  };
  const committedPayload = `cache/temp/asset_import/${last.import_id}/payload`;
  await withAssetImportJob(dictionary, await generation(), signal, async (_file, _plan, _preflight, place, readyPlan) => {
    const options = {id:waiting.id, attemptId:waiting.attemptId, signal, place, readyPlan,
      onResult:(source, result) => {
        const expected = source.name === sources[0].name && mixed ? first : last;
        assert.equal(result.importId, expected.import_id);
      }};
    await assert.rejects(placeReadyImports({...options, selectedIds:[last.import_id, last.import_id + 1]}));
    assert.equal(env.files.has("assets/images/last.png"), false);
    env.failures.add(committedPayload);
    await assert.rejects(placeReadyImports({...options, selectedIds:mixed ? [first.import_id, last.import_id] : [last.import_id]}),
      {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  });
  const durable = structuredClone(store.get(last.import_id));
  assert.equal(durable.result,"new_saved");
  const batches = env.imports.get("asset_import_batches");
  assert.equal([...batches.values()][0].phase,"committed");
  env.failures.delete(committedPayload);
  if (mixed) {
    env.files.delete(`cache/temp/asset_import/${first.import_id}/payload`);
    env.files.delete("assets/images/first.png");
    env.files.delete("assets/images/last.png");
    const verification = env.imports.get("asset_verification");
    const path = "./assets/images/last.png";
    const expected = structuredClone(verification.get(path));
    const conflicting = {...expected, import_id:first.import_id};
    verification.set(path, conflicting);
    await assert.rejects(recoverAssetOperations(dictionary), /配置と検証記録が一致しません/);
    assert.equal(env.files.has(path.slice(2)), false);
    assert.deepEqual(verification.get(path), conflicting);
    verification.delete(path);
    await assert.rejects(recoverAssetOperations(dictionary), {reason:"committed_missing"});
    assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
    assert.equal(env.files.has("assets/images/first.png"), false);
    const repairs = env.imports.get("asset_repair_operations");
    assert.deepEqual([...repairs.values()].map(record => [record.scope_import_id, record.phase]), [[last.import_id,"committed"]]);
    await repairCommittedImportedAssets(dictionary, [
      {size:1, useFile:() => assert.fail("A different size cannot match a repair")},
      {size:png.length, useFile:use => use(new Blob([Buffer.alloc(png.length)]))},
      {size:png.length, useFile:use => use(new Blob([png]))},
    ]);
    assert.deepEqual(Buffer.from(env.files.get("assets/images/first.png")), png);
    assert.deepEqual(verification.get(path), expected);
    assert.deepEqual(store.get(last.import_id),durable);
    assert.equal(batches.size,0);
    assert.equal(repairs.size,0);
    return;
  }
  const damagedPayload = localDamaged || damaged;
  if (damagedPayload) env.files.set(committedPayload, "unexpected staging bytes");
  else env.files.delete(committedPayload);
  env.files.delete("assets/images/last.png");
  env.files.set("assets/images/replica/last.png","unexpected bytes");
  await assert.rejects(recoverAssetOperations(dictionary),
    {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED",reason:"committed_hash_mismatch",
      message:/素材操作 \d+[\s\S]+last\.png（欠落）[\s\S]+replica\/last\.png（内容不一致）/});
  assert.equal(env.files.has("assets/images/last.png"),false);
  assert.equal(env.files.get("assets/images/replica/last.png"),"unexpected bytes");
  if (localDamaged) env.files.set("assets/images/last.png",png);
  else if (!damaged) env.files.set("assets/images/replica/last.png",png);
  const repairRecords = env.imports.get("asset_repair_operations");
  const failing = damaged || localDamaged ? "assets/images/replica/last.png" : "assets/images/last.png";
  env.failures.add(failing);
  if (provideFile) {
    if (!damaged) {
      env.files.delete("assets/images/replica/last.png");
      await assert.rejects(recoverAssetOperations(dictionary), {reason:"committed_missing"});
    }
    await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob(["wrong"])), /SHA-256/);
    if (damaged) {
      await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob([png]), () => false), /承認/);
      assert.equal(env.files.get(failing),"unexpected bytes");
    }
    assert.equal(repairRecords.size,0);
    const confirm = details => {
      assert.equal(damaged,true);
      assert.deepEqual(details.damaged,["./assets/images/replica/last.png"]);
      return true;
    };
    await assert.rejects(repairCommittedImportedAsset(dictionary,new Blob([png]), confirm),
      {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  } else {
    await assert.rejects(recoverAssetOperations(dictionary), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
  }
  const [pendingRepair] = repairRecords.values();
  assert.equal(pendingRepair.phase,"prepared");
  if (provideFile) {
    assert.match(pendingRepair.entries[0].source_path,/^\.\/cache\/temp\/asset_repair\/[0-9]+\/payload$/);
    assert.equal(pendingRepair.entries[1].source_path,pendingRepair.entries[0].source_path);
  } else if (localDamaged) {
    assert.equal(pendingRepair.confirmed_at,null);
    assert.equal(pendingRepair.entries[0].source_path,null);
    assert.equal(pendingRepair.entries[1].source_path,"./assets/images/last.png");
  } else {
    assert.equal(pendingRepair.entries[0].source_path,"./assets/images/replica/last.png");
    assert.equal(pendingRepair.entries[1].source_path,null);
  }
  const evidence = `cache/temp/asset_repair/${pendingRepair.repair_id}/evidence/1`;
  if (damaged || localDamaged) {
    assert.equal(pendingRepair.entries[1].expected_before_sha256,createHash("sha256").update("unexpected bytes").digest("hex"));
    assert.equal(await new Blob([env.files.get(evidence)]).text(),"unexpected bytes");
    assert.equal(env.files.get(failing),"unexpected bytes");
  }
  env.failures.delete(failing);
  env.writes.length = 0;
  await recoverAssetOperations(dictionary);
  assert.deepEqual(env.writes.filter(path => path.startsWith("assets/")),
    damaged || localDamaged ? ["assets/images/replica/last.png"]
      : provideFile ? ["assets/images/last.png","assets/images/replica/last.png"] : ["assets/images/last.png"]);
  if (damaged || localDamaged) assert.equal(await new Blob([env.files.get(evidence)]).text(),"unexpected bytes");
  if (provideFile) assert.equal(env.files.has(pendingRepair.entries[0].source_path.slice(2)),false);
  assert.deepEqual(store.get(last.import_id),durable);
  assert.equal(batches.size,0);
  assert.equal(repairRecords.size,0);
  if (damagedPayload) assert.equal(env.files.get(committedPayload),"unexpected staging bytes");
  assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
  assert.equal(env.files.has("assets/images/first.png"), false);
  assert.equal(store.get(first.import_id).state, "ready");
  const payload = `cache/temp/asset_import/${first.import_id}/payload`;
  assert.equal(env.files.has(payload), true);
  const deletion = new LocalDeletion();
  await assert.rejects(deletion.preview({categories:["queued_imports"], assetPaths:[payload]}),
    {supportCode:"LOCAL_DELETION_CATEGORY_RETIRED"});
  assert.equal(env.files.has(payload), true);
  assert.equal(store.get(first.import_id).state, "ready");
  assert.deepEqual(Buffer.from(env.files.get("assets/images/last.png")), png);
}

test("resuming a stage-only job preserves ready payloads and restores lost copies",
  t => checkCommittedImportRepair(t, false));
test("a re-provided file restores a committed asset after all saved copies are lost",
  t => checkCommittedImportRepair(t, true));
test("an approved repair preserves damaged bytes before replacing a committed asset",
  t => checkCommittedImportRepair(t, "damaged"));
test("a verified sibling repairs a damaged committed copy and preserves evidence across restart",
  t => checkCommittedImportRepair(t, "local-damaged"));
test("committed recovery fixes a recoverable item while preserving an unresolved sibling item",
  t => checkCommittedImportRepair(t, "mixed"));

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

test("Quest checkpoint save waits for asynchronous input and readback checks", async t => {
  const env = browser();
  t.after(() => env.restore());
  env.records.set("state", {initialized:true,story_read_flags:{},quest_clear_flags:{}, balances:{1:1}, applied_runs:[], results:{},
    kuu_access:null, quest_entry_pending:null,
    episode_pt_by_character_id:{}, offline_balance_revision:0, next_run_id:3});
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

test("initial dictionary publication and replacement have distinct Scene prerequisites", async () => {
  const env = browser();
  const body = emptyDictionary;
  const sha256 = createHash("sha256").update(body).digest("hex");
  const keys = ["png","jpg","hca","usm","plist","exportjson"];
  const files = Object.fromEntries(keys.map(key=>[key,{sha256,sizeBytes:body.length}]));
  const release = {commitSha:"a".repeat(40),releaseTag:"test"};
  const path = "assets/dict/active.json";
  const savedFetch = globalThis.fetch;
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis,"location");
  try {
    for (const key of keys) env.files.set(`assets/dict/generations/1/${key}/assets_dict.json`,body);
    const first = await activateDictionaryGeneration({generationId:1,validationLevel:"schema_only",files},
      {...release,baseActiveRevision:null});
    assert.equal(first.active_revision,1);
    assert.equal(JSON.parse(env.files.get(path)).generation_id,1);
    env.files.delete(path);
    env.readbacks.set(path, "truncated");
    await assert.rejects(syncDictionaryPointer(first), {supportCode:"DICTIONARY_POINTER_SYNC_FAILED"});
    env.readbacks.delete(path);
    await syncDictionaryPointer(first);
    assert.deepEqual(JSON.parse(await new Blob([env.files.get(path)]).text()),first);
    env.files.set(path, JSON.stringify(first));
    const entries = keys.map(key => ({kind:"asset_dictionary",path:`./assets/dict/${key}/assets_dict.json`,
      sha256,size_bytes:body.length}));
    assert.equal(await activeDictionaryMatchesManifest(entries),true);
    entries[0].sha256 = "a".repeat(64);
    assert.equal(await activeDictionaryMatchesManifest(entries),false);
    assert.deepEqual(JSON.parse(env.files.get(path)),first);
    await assert.rejects(activateDictionaryGeneration({generationId:2,validationLevel:"schema_only",files},
      {...release,baseActiveRevision:1}), /requires Scene validation/);
    assert.equal(JSON.parse(env.files.get(path)).generation_id,1);
    const newPngDictionary = dictionaryFixture("portrait/new.png");
    const replacementFiles = {...files,png:{sizeBytes:Buffer.byteLength(newPngDictionary),
      sha256:createHash("sha256").update(newPngDictionary).digest("hex")}};
    for (const key of keys) env.files.set(`assets/dict/generations/2/${key}/assets_dict.json`,
      key === "png" ? newPngDictionary : body);
    await assert.rejects(activateDictionaryGeneration({generationId:2,validationLevel:"schema_only",files:replacementFiles},
      {...release,baseActiveRevision:1,prepareActivation:async record => {
        assert.equal(record.generation_id, 2);
        assert.equal(record.files.png.sha256, replacementFiles.png.sha256);
        throw new Error("candidate Scene refused");
      }}), /candidate Scene refused/);
    assert.deepEqual(JSON.parse(env.files.get(path)),first);
    const candidate = JSON.stringify({schema_version:1,files:[...keys].sort().map(key => ({
      kind:"asset_dictionary",path:`./assets/dict/${key}/assets_dict.json`,
      sha256:replacementFiles[key].sha256,size_bytes:replacementFiles[key].sizeBytes,
    }))});
    const source = {schema_version:2,commit_sha:"b".repeat(40),release_tag:null};
    const revision = createHash("sha256").update(candidate).digest("hex");
    const stage = `cache/game_assets/${source.commit_sha}/${revision}`;
    env.files.set(`${stage}/game_assets_manifest.json`,candidate);
    for (const key of keys) env.files.set(`${stage}/${replacementFiles[key].sha256}`,
      key === "png" ? newPngDictionary : body);
    env.records.set("local-id:generation_id",2);
    globalThis.fetch = () => assert.fail("Staged dictionary must not be fetched again");
    const prepared = await prepareDictionaryFromRevision({source,revision});
    assert.equal(prepared.generationId,3);
    const stagedPng = env.files.get("assets/dict/generations/3/png/assets_dict.json");
    assert.equal(await new Blob([stagedPng]).text(),newPngDictionary);
    assert.deepEqual(await prepareDictionaryFromRevision({source,revision}),prepared);
    assert.deepEqual(JSON.parse(env.files.get(path)),first);
    const png = "assets/dict/generations/1/png/assets_dict.json";
    env.files.delete(png);
    Object.defineProperty(globalThis,"location",{configurable:true,value:{protocol:"https:"}});
    globalThis.fetch = async requested => {
      assert.equal(requested,"./assets/dict/png/assets_dict.json");
      return new Response("[]");
    };
    await assert.rejects(repairActiveDictionaryGeneration(), /assets\/dict\/png/);
    assert.equal(env.files.has(png),false);
    globalThis.fetch = async () => new Response(body);
    assert.equal(await repairActiveDictionaryGeneration(),true);
    assert.equal(new TextDecoder().decode(env.files.get(png)),body);
    assert.deepEqual(JSON.parse(env.files.get(path)),first);
    const active = await activateDictionaryGeneration(prepared, {
      commitSha:source.commit_sha, releaseTag:source.release_tag, baseActiveRevision:1, prepareActivation:async () => {},
    });
    const moved = dictionaryFixture("new/NEW.PNG");
    const movedPng = {sizeBytes:Buffer.byteLength(moved), sha256:createHash("sha256").update(moved).digest("hex")};
    for (const key of keys) env.files.set(`assets/dict/generations/4/${key}/assets_dict.json`, key === "png" ? moved : body);
    env.files.set("assets/portrait/new.png","saved user asset");
    const moveEntries = JSON.parse(candidate).files.map(entry => entry.path.endsWith("/png/assets_dict.json")
      ? {...entry, sha256:movedPng.sha256, size_bytes:movedPng.sizeBytes} : entry);
    const plan = () => withLocks(ASSET_STORAGE_WRITE_LOCKS, () => planStaticDictionaryReplacement(
      {...prepared, generationId:4, files:{...prepared.files,png:movedPng}}, source, moveEntries));
    const replacement = await plan();
    assert.equal(replacement.next.generation_id, 4);
    assert.deepEqual(replacement.obsolete, []);
    assert.equal(env.files.get("assets/portrait/new.png"), "saved user asset");
    assert.equal(env.files.has("assets/new/NEW.PNG"), false);
    assert.deepEqual(JSON.parse(env.files.get(path)),active);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedLocation) Object.defineProperty(globalThis,"location",savedLocation);
    else delete globalThis.location;
    env.restore();
  }
});

test("managed catalog resumes offline and accepts only same-build gap filling", async () => {
  const env = browser();
  const originalFetch = globalThis.fetch;
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  const imageDecoder = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  const fallbackPath = "./assets/fallback_assets/character.png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const pngHash = createHash("sha256").update(png).digest("hex");
  const decodedImages = [];
  let imageDecodeFailure = null;
  Object.defineProperty(globalThis,"createImageBitmap",{configurable:true,value:async blob => {
    assert.equal(blob.type,"image/png");
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()),png);
    if (imageDecodeFailure) throw imageDecodeFailure;
    const image = { closed:false, close(){this.closed = true;} };
    decodedImages.push(image);
    return image;
  }});
  const paths = ["gacha_normal_0.json", "gacha_rare_0.json", "gacha_rare_1.json"]
    .map(name => "./assets/gacha/" + name);
  const table = JSON.stringify({R:[1005],SR:[1002],SSR:[1003],UR:[1004]});
  const itemNames = ["聖王石", "ゴールド", "騎士ポイント", "騎士メダル"];
  const masterEntries = [
    ["./assets/data/character/character_master.csv", "character_csv",
      "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n" +
      [1001,1002,1003,1004,1005].map(id => `${id},0,${id === 1001 ? 0 : 1},100,1,1,1,1,0,0,0,0,0,0\n`).join("")],
    ["./assets/data/items.csv", "offline_item_csv",
      "ID,Name,IconFileName\n" + itemNames.map((name,index) => `${index+1},${name},\n`).join("")],
    ["./assets/data/skill/skill_master.csv", "skill_csv",
      "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n1,,,ENEMY_ONE_ATTACK,,1,0,0,42\n"],
    [fallbackPath, "fallback_asset", png],
  ];
  const distinctTables = [
    table,
    JSON.stringify({R:[1002],SR:[1003],SSR:[1004],UR:[1005]}),
    JSON.stringify({R:[1003],SR:[1004],SSR:[1005],UR:[1002]}),
  ];
  const entries = [...masterEntries, ...paths.map((path,index) => [path,"gacha_json",distinctTables[index]])];
  const bodies = new Map(entries.map(([path,,body]) => [path,body]));
  const manifestFor = rows => JSON.stringify({schema_version:1, files:rows.map(([path,kind,body]) => ({
    path, kind, size_bytes:Buffer.byteLength(body),
    sha256:createHash("sha256").update(body).digest("hex"),
  }))});
  const manifest = manifestFor(entries);
  let servedManifest = manifest;
  const source = {schema_version:2, commit_sha:"a".repeat(40), release_tag:"fixture"};
  const localOrigin = "https://client.invalid";
  let online = true;
  const requestedPaths = [];
  const interruptedTransfers = new Set();
  const available = new Set([...masterEntries.map(([path]) => path), paths[0]]);
  Object.defineProperty(globalThis, "location", {configurable:true, value:{origin:localOrigin}});
  globalThis.fetch = async input => {
    assert.equal(online, true, "saved candidates must not trigger network requests");
    const url = String(input);
    let response;
    if (url === localOrigin + "/game_assets_manifest.json") {
      response = new Response(servedManifest);
    } else {
      const path = "." + new URL(url).pathname;
      requestedPaths.push(path);
      if (interruptedTransfers.has(path)) throw new TypeError("synthetic network failure");
      response = available.has(path) ? new Response(bodies.get(path)) : new Response(null, {status:404});
    }
    Object.defineProperty(response, "url", {value:url});
    return response;
  };
  try {
    const invalidTable = "{}";
    const fixedEntries = entries.map(row => row[0] === paths[2] ? [row[0], row[1], invalidTable] : row);
    const clientVersion = "fixed-gacha-fixture";
    const id = createHash("sha256").update(clientVersion).digest().readUIntBE(0, 6);
    const packaged = [
      ["LICENSE", "license"], ["assets/scene/scene_index.json", "scene_index"], ["assets/scene/title.json", "scene_json"],
      ["assets/scene/loading_assets.json", "scene_json"], ["assets/scene/scene_downloading.json", "scene_json"],
      ["bootstrap/bootstrap.js", "javascript"], ["bootstrap/index.html", "html"],
      ["build-state.js", "javascript"],
      ["data/bootstrap-install.js", "javascript"], ["data/bootstrap-quest-recovery.js", "javascript"], ["index.html", "html"],
      ["manifest.webmanifest", "web_app_manifest"], ["pkg/reorsg_client.js", "javascript"],
      ["pkg/reorsg_client_bg.wasm", "wasm"], ["sw.js", "service_worker"],
    ].map(([path, kind]) => ["./" + path, kind, "{}"]);
    const missingQuest = "./assets/quest/1.json";
    const rows = [...fixedEntries, [missingQuest, "quest_json", "{}"],
      ["./assets/scene/gacha.json", "scene_json", "{}"], ...packaged];
    rows.sort(([left], [right]) => left < right ? -1 : Number(left !== right));
    const {files} = JSON.parse(manifestFor(rows));
    const fixedManifest = JSON.stringify({schema_version:3, client_version:clientVersion, client_build_id:id,
      game_assets_commit_sha:source.commit_sha, supported_dictionary_schema_versions:[2], files});
    const parsed = assetPolicy("staticManifestV3", fixedManifest);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    const misplacedAsset = {...JSON.parse(fixedManifest), files:[
      {path:"./Assets/fixture.json", kind:"static_resource", size_bytes:2, sha256:"b".repeat(64)}, ...files,
    ]};
    assert.match(assetPolicy("staticManifestV3", JSON.stringify(misplacedAsset)).error,
      /invalid_static_manifest_entry/);
    const missingProgressScene = {...JSON.parse(fixedManifest),
      files:files.filter(entry => entry.path !== "./assets/scene/scene_downloading.json")};
    assert.match(assetPolicy("staticManifestV3", JSON.stringify(missingProgressScene)).error,
      /missing_required_static_manifest_entry/);
    const withoutQuestRecovery = JSON.parse(fixedManifest);
    withoutQuestRecovery.files = withoutQuestRecovery.files.filter(entry => entry.path !== "./data/bootstrap-quest-recovery.js");
    assert.match(assetPolicy("staticManifestV3", JSON.stringify(withoutQuestRecovery)).error,
      /missing_required_static_manifest_entry/);
    const missingWorkerState = JSON.parse(fixedManifest);
    missingWorkerState.files = missingWorkerState.files.filter(entry => entry.path !== "./build-state.js");
    assert.match(assetPolicy("staticManifestV3", JSON.stringify(missingWorkerState)).error,
      /missing_required_static_manifest_entry/);
    const misnamedWorkerState = files.find(entry => entry.path === "./build-state.js");
    missingWorkerState.files.unshift({...misnamedWorkerState,path:"./Build-state.js"});
    assert.match(assetPolicy("staticManifestV3", JSON.stringify(missingWorkerState)).error,
      /missing_required_static_manifest_entry/);
    const projected = new Map();
    projectBuildMetadata(parsed.value, projected);
    const fixedBuild = {id, gameAssetsHash:createHash("sha256").update(projected.get("game_assets_manifest.json")).digest("hex"),
      manifestHash:createHash("sha256").update(fixedManifest).digest("hex"), cacheName:"fixed-fixture-cache"};
    env.files.set(`game/versions/${id}/static_manifest.json`, fixedManifest);
    env.files.set(`game/versions/${id}/game_assets_manifest.json`, "{}");
    const storagePrefix = `assets/.versions/${id}/`;
    const buildPrefix = `/builds/${id}/`;
    for (const [path, body] of bodies) {
      if (available.has(path)) env.files.set(storagePrefix + path.slice("./assets/".length), body);
    }
    const installed = new GameAssets(core, source, fixedBuild.manifestHash, undefined, null, fixedBuild);
    const fallbackEntry = files.find(entry => entry.path === "./assets/fallback_assets/character.png");
    const fixedFallbackPath = storagePrefix + "fallback_assets/character.png";
    const savedFallback = env.files.get(fixedFallbackPath);
    env.files.delete(fixedFallbackPath);
    const missingFallback = await installed.prepareCharacterFallback(fallbackEntry);
    assert.equal(missingFallback.kind, "missing");
    assert.equal(missingFallback.path, fallbackEntry.path);
    assert.equal(missingFallback.diagnostic, "fallback_file_missing");
    env.files.set(fixedFallbackPath, savedFallback);
    imageDecodeFailure = new DOMException("Invalid image", "InvalidStateError");
    const invalidFallback = await installed.prepareCharacterFallback(fallbackEntry);
    assert.equal(invalidFallback.kind, "invalid_published_data");
    assert.equal(invalidFallback.diagnostic, "fallback_decode_failed");
    assert.equal(invalidFallback.exception, imageDecodeFailure);
    imageDecodeFailure = null;
    assert.equal((await installed.prepareCharacterFallback(fallbackEntry)).ok, true);
    const common = await installed.prepare({featureKinds:[]});
    assert.equal(common.featurePrepared, true, JSON.stringify(common));
    assert.equal(installed.gachaReady("normal", 0).ok, false);
    const gacha = await installed.prepare({featureKinds:["gacha_json"]});
    assert.equal(gacha.featurePrepared, true, JSON.stringify(gacha));
    assert.equal(installed.gachaReady("normal", 0).ok, true);
    const prepared = await installed.prepare();
    assert.equal(installed.hasPublishedCandidate, true, JSON.stringify(prepared));
    assert.equal(installed.gachaReady("normal", 0).ok, true);
    assert.equal(installed.gachaReady("rare", 0).ok, false);
    assert.ok(prepared.failures.some(failure => failure.path === paths[1]));
    const [localPath, cachePath] = [paths[0], paths[1]];
    const localUrl = localOrigin + localPath.slice(1);
    const cached = new Map([[localOrigin + cachePath.slice(1), new Response(bodies.get(cachePath))]]);
    const recovered = await collectDistributionFiles({
      files:files.filter(entry => [localPath, cachePath].includes(entry.path)).map(entry =>
        ({...entry, path:entry.path.slice(2)})),
      plannedFiles:[{content_type:"application/json"}, {content_type:"application/json"}],
      baseUrl:new URL(localOrigin), activeBuild:fixedBuild, reuseActive:true, fixedBuild:true,
      scenePaths:new Set(), unavailable:new Map(), onProgress(){},
      cache:{
        match:async url => cached.get(String(url))?.clone(),
        put:async (url, response) => cached.set(String(url), response),
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.value.size, 2);
    assert.equal(await cached.get(localUrl).text(), bodies.get(localPath));
    const repairedStorage = storagePrefix + cachePath.slice("./assets/".length);
    assert.equal(await new Blob([env.files.get(repairedStorage)]).text(), bodies.get(cachePath));
    env.files.delete(repairedStorage);
    assert.deepEqual(requestedPaths, []);
    const previousBuild = selectedClientBuild();
    const savedFetch = globalThis.fetch;
    const savedCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
    const savedBuildState = Object.getOwnPropertyDescriptor(globalThis, "reorsgClientBuildState");
    const cachedPaths = [], repairedPaths = [];
    const repairedCache = new Map();
    let corruptCacheRead = false;
    let oversizedGacha = false;
    try {
      selectClientBuild(fixedBuild);
      let buildState = {active:{...fixedBuild, id:fixedBuild.id + 1}};
      Object.defineProperty(globalThis, "reorsgClientBuildState", {configurable:true, value:async () => buildState});
      Object.defineProperty(globalThis, "location", {configurable:true,
        value:new URL(localOrigin + buildPrefix + "index.html")});
      Object.defineProperty(globalThis, "caches", {configurable:true, value:{async open(name) {
        if (name === "reorsg-active") return {match:async () => undefined};
        assert.equal(name,fixedBuild.cacheName);
        return {
          match:async url => corruptCacheRead ? new Response("corrupt") : repairedCache.get(String(url))?.clone(),
          put:async (url, response) => {
            cachedPaths.push(String(url));
            repairedCache.set(String(url), response);
          },
        };
      }}});
      globalThis.fetch = async (input, options) => {
        const path = new URL(input).pathname;
        repairedPaths.push(path);
        assert.equal(options.headers["X-ReORSG-Update-Revision"], fixedBuild.manifestHash);
        return path === buildPrefix + paths[1].slice(2)
          ? new Response(bodies.get(paths[1]) + (oversizedGacha ? " " : "")) : new Response(invalidTable);
      };
      assert.equal((await installed.prepare({redownload:true})).ok, false);
      assert.deepEqual(repairedPaths, []);
      buildState = {active:fixedBuild};
      const repaired = await installed.prepare({redownload:true, repairKinds:["gacha_json"]});
      assert.equal(installed.gachaReady("rare", 0).ok,true,JSON.stringify(repaired));
      assert.deepEqual(repairedPaths, paths.slice(1).map(path => buildPrefix + path.slice(2)));
      assert.deepEqual(cachedPaths, [localOrigin + paths[1].slice(1)]);
      assert.equal(await new Blob([env.files.get(storagePrefix + paths[1].slice(9))]).text(), bodies.get(paths[1]));
      assert.equal(env.files.has(storagePrefix + paths[2].slice(9)), false);
      assert.equal(repaired.failures.find(failure => failure.path === paths[2]).kind, "invalid_published_data");
      assert.equal(repaired.failures.find(failure => failure.path === missingQuest).kind, "missing");
      env.files.delete(repairedStorage);
      corruptCacheRead = true;
      const badReadback = await installed.prepare({redownload:true, repairKinds:["gacha_json"]});
      assert.equal(installed.gachaReady("rare", 0).kind, "corrupt");
      assert.equal(installed.gachaReady("rare", 0).diagnostic, "size_mismatch");
      assert.equal(badReadback.failures.find(failure => failure.path === paths[1]).diagnostic, "size_mismatch");
      assert.equal(badReadback.failures.find(failure => failure.path === paths[2]).kind, "invalid_published_data");
      assert.equal(repairedPaths.filter(path => path === buildPrefix + paths[2].slice(2)).length, 1);
      env.files.delete(repairedStorage);
      oversizedGacha = true;
      const mismatched = await installed.prepare({redownload:true, repairKinds:["gacha_json"]});
      const mismatch = mismatched.failures.find(failure => failure.path === paths[1]);
      assert.equal(mismatch.kind, "corrupt");
      assert.equal(mismatch.diagnostic, "size_mismatch");
      assert.equal(mismatch.logContext.actual_size, mismatch.logContext.expected_size + 1);
      assert.equal(env.files.has(repairedStorage), false);
      oversizedGacha = false;
      corruptCacheRead = false;
      const priorRequests = repairedPaths.length;
      let concurrentScan;
      const repair = installed.prepare({redownload:true, repairKinds:["gacha_json"],
        onProgress(task) {
          if (!concurrentScan && task === "不足しているゲームデータを再取得中")
            concurrentScan = installed.prepare();
        }});
      const restored = await repair;
      assert.ok(concurrentScan);
      const scanned = await concurrentScan;
      assert.ok(!scanned.failures.some(failure => failure.path === paths[1]));
      assert.equal(installed.gachaReady("rare", 0).ok, true, JSON.stringify(restored));
      assert.ok(!repairedPaths.slice(priorRequests).includes(buildPrefix + paths[1].slice(2)));
      assert.equal(await new Blob([env.files.get(repairedStorage)]).text(), bodies.get(paths[1]));
    } finally {
      selectClientBuild(previousBuild);
      if (savedBuildState) Object.defineProperty(globalThis, "reorsgClientBuildState", savedBuildState);
      else delete globalThis.reorsgClientBuildState;
      globalThis.fetch = savedFetch;
      Object.defineProperty(globalThis, "location", {configurable:true, value:{origin:localOrigin}});
      if (savedCaches) Object.defineProperty(globalThis, "caches", savedCaches);
      else delete globalThis.caches;
    }

    const original = new GameAssets(core, source, "fixture-build");
    const staticEntry = {size_bytes: png.length, sha256: pngHash};
    assert.equal((await original.prepareCharacterFallback({...staticEntry, size_bytes: 1})).diagnostic,
      "static_manifest_mismatch");
    const fallbackReady = await original.prepareCharacterFallback(staticEntry);
    assert.equal(fallbackReady.ok, true, JSON.stringify(fallbackReady));
    const fallbackPathInOpfs = "assets/fallback_assets/character.png";
    const savedImage = env.files.get(fallbackPathInOpfs);
    assert.ok(savedImage);
    available.delete(fallbackPath);
    assert.equal((await original.prepareCharacterFallback(staticEntry, {redownload: true})).kind, "missing");
    assert.deepEqual(env.files.get(fallbackPathInOpfs), savedImage);
    available.add(fallbackPath);
    const [skillPath, skillKind, skillCsv] = masterEntries[2];
    const duplicateSkillCsv = skillCsv + skillCsv.trimEnd().split("\n").at(-1) + "\n";
    servedManifest = manifestFor(entries.map(row => row[0] === skillPath
      ? [skillPath, skillKind, duplicateSkillCsv] : row));
    for (const path of paths) available.add(path);
    const mismatch = await original.prepare({redownload: true});
    assert.equal(mismatch.diagnostic, "size_mismatch");
    bodies.set(skillPath, duplicateSkillCsv);
    available.delete(paths[1]);
    const mixed = await original.prepare({redownload: true});
    assert.equal(mixed.code,"MASTER_DUPLICATE_ID");
    assert.ok(mixed.masterDiagnostics.length > 0);
    assert.deepEqual(mixed.failures.map(({kind,path}) => [kind,path]),
      [["invalid_published_data",skillPath],["missing",paths[1]]]);
    assert.deepEqual(mixed.failures[0].masterDiagnostics, mixed.masterDiagnostics);
    assert.equal(mixed.failures[0].commitSha, source.commit_sha);
    assert.equal(mixed.failures[0].previousActive, false);
    assert.equal(original.hasPublishedCandidate,false);
    available.add(paths[1]);
    const invalid = await original.prepare({redownload: true});
    assert.equal(invalid.kind, "invalid_published_data");
    assert.equal(invalid.diagnostic, "duplicate_id");
    assert.equal(original.hasPublishedCandidate, false);
    requestedPaths.length = 0;
    const retry = new GameAssets(core, source, "fixture-build");
    assert.deepEqual(await retry.prepare({redownload: true}), invalid);
    assert.deepEqual(requestedPaths, []);
    const invalidSkillCsv = skillCsv.replace("ENEMY_ONE_ATTACK,,1", "ENEMY_ONE_ATTACK,,");
    bodies.set(skillPath, invalidSkillCsv);
    servedManifest = manifestFor(entries.map(row => row[0] === skillPath
      ? [skillPath, skillKind, invalidSkillCsv] : row));
    const invalidValue = await retry.prepare({redownload: true});
    assert.equal(invalidValue.code, "PUBLISHED_DATA_INVALID", JSON.stringify(invalidValue));
    const brokenCsv = skillCsv + '"unterminated';
    bodies.set(skillPath, brokenCsv);
    servedManifest = manifestFor(entries.map(row => row[0] === skillPath
      ? [skillPath, skillKind, brokenCsv] : row));
    available.delete(paths[1]);
    const mixedCsv = await retry.prepare({redownload: true});
    assert.equal(mixedCsv.diagnostic,"invalid_csv");
    assert.deepEqual(mixedCsv.failures.map(({kind,path}) => [kind,path]),
      [["invalid_published_data",skillPath],["missing",paths[1]]]);
    assert.equal(mixedCsv.failures[0].invalidCsv[0].sha256, createHash("sha256").update(brokenCsv).digest("hex"));
    available.add(paths[1]);
    const invalidUtf8 = Buffer.from([0xff]);
    bodies.set(skillPath, invalidUtf8);
    servedManifest = manifestFor(entries.map(row => row[0] === skillPath
      ? [skillPath, skillKind, invalidUtf8] : row));
    const invalidEncoding = await retry.prepare({redownload: true});
    assert.equal(invalidEncoding.kind,"invalid_published_data");
    assert.equal(invalidEncoding.diagnostic,"invalid_utf8");
    assert.equal(invalidEncoding.path,skillPath);
    assert.equal(retry.hasPublishedCandidate,false);
    requestedPaths.length = 0;
    assert.deepEqual(await retry.prepare({redownload: true}),invalidEncoding);
    assert.deepEqual(requestedPaths,[]);
    available.delete(paths[1]);
    available.delete(paths[2]);
    interruptedTransfers.add(paths[1]);
    bodies.set(skillPath, skillCsv);
    servedManifest = manifest;
    requestedPaths.length = 0;
    const initial = await original.prepare();
    assert.equal(initial.failures?.length, 2, JSON.stringify(initial));
    assert.equal(initial.failures.find(({path}) => path === paths[1])?.kind,"network");
    assert.equal(initial.failures.find(({path}) => path === paths[1])?.exception?.name,"TypeError");
    assert.equal(initial.failures.find(({path}) => path === paths[2])?.kind,"missing");
    assert.equal(initial.failures.find(({path}) => path === paths[2])?.httpStatus,404);
    interruptedTransfers.clear();
    assert.deepEqual(initial.publication, {stored:entries.length - 2, total:entries.length});
    assert.equal(requestedPaths.includes(fallbackPath), false);
    const markerPath = "cache/game_assets/candidate.json";
    const activeMarker = env.files.get(markerPath);
    available.add(paths[1]);
    available.add(paths[2]);
    const newerSource = {...source, commit_sha:"b".repeat(40)};
    const additions = [
      ["./assets/data/ability/ability_master.csv", "ability_csv",
        "ID,Name,Description,Effect,Condition,EffectLevel,Attribute\n1,,,SELF_BUFF_ATK,ALWAYS,1,\n"],
      ["./assets/data/tactics/tactics_master.csv", "tactics_csv",
        "ID,Name,Description,TP,Target,LimitType,Limit,Effect,EffectLevel,Talent,IconID\n1,,,0,PARTY_ALL,Time,5,BUFF_ATK_DEF,7,0,42\n"],
      ["./assets/data/formation/formation.csv", "formation_csv",
        "ID,Name,Description,GridID1,Effect,GridID2,Effect,GridID3,Effect,GridID4,Effect,GridID5,Effect\n1,Example,,1,BATTLE_ALL_ATKUP1,,,,,,,,\n"],
      ["./assets/quest/1.json", "quest_json", JSON.stringify({
        clear_rewards:[{item_id:1,count:55}],
        enemy_status:{9:{attribute:0,hp:0.25,attack:10000,defense:0,speed:32,skill1:0,skill2:0,gold:3,objecttype:0,animationeffect:0}},
        wave1:{placement:{mode:"fixed",slots:{1:{id:9,multi:[],drop:{2:{probability:1,count:5}},bosstype:0}}}},
        wave2:{placement:{mode:"fixed",slots:{1:{id:9,multi:[],drop:{3:{probability:1,count:1100}},bosstype:0}}}},
      })],
    ];
    for (const [path,,body] of additions) {
      available.add(path);
      bodies.set(path,body);
    }
    const newerEntries = [...entries,...additions].sort(([a],[b]) => a < b ? -1 : 1);
    const questPath = "./assets/quest/1.json";
    const validQuest = bodies.get(questPath);
    const invalidQuest = validQuest.replace('"wave1"','"wave3"');
    bodies.set(questPath,invalidQuest);
    const badManifest = manifestFor(newerEntries.map(row => row[0] === questPath
      ? [questPath, "quest_json", invalidQuest] : row));
    const invalidRevision = await original.stageRevision({source:newerSource, manifest:new TextEncoder().encode(badManifest)});
    assert.equal(invalidRevision.kind,"invalid_published_data");
    assert.equal(invalidRevision.path,questPath);
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    bodies.set(questPath,invalidUtf8);
    const invalidEncodingManifest = manifestFor(newerEntries.map(row => row[0] === questPath
      ? [questPath, "quest_json", invalidUtf8] : row));
    const invalidEncodingRevision = await original.stageRevision({source:newerSource,
      manifest:new TextEncoder().encode(invalidEncodingManifest)});
    assert.equal(invalidEncodingRevision.kind,"invalid_published_data");
    assert.equal(invalidEncodingRevision.quest_id,1);
    assert.equal(invalidEncodingRevision.diagnostic,"invalid_quest_definition:invalid_utf8");
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    bodies.set(questPath,validQuest);
    bodies.set(paths[0],invalidUtf8);
    const invalidDrawManifest = manifestFor(newerEntries.map(row => row[0] === paths[0]
      ? [paths[0], "gacha_json", invalidUtf8] : row));
    const invalidDrawRevision = await original.stageRevision({source:newerSource,
      manifest:new TextEncoder().encode(invalidDrawManifest)});
    assert.equal(invalidDrawRevision.kind,"invalid_published_data");
    assert.equal(invalidDrawRevision.path,paths[0]);
    assert.equal(invalidDrawRevision.diagnostic,"invalid_gacha_table:invalid_utf8");
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    bodies.set(paths[0],distinctTables[0]);
    const newerManifest = manifestFor(newerEntries);
    requestedPaths.length = 0;
    const staged = await original.stageRevision({source:newerSource, manifest:new TextEncoder().encode(newerManifest)});
    assert.equal(staged.staged,true,JSON.stringify(staged));
    assert.equal(requestedPaths.includes(skillPath),false);
    assert.equal(requestedPaths.includes("./assets/quest/1.json"),true);
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    const revision = createHash("sha256").update(newerManifest).digest("hex");
    assert.equal(JSON.parse(env.files.get(`cache/game_assets/${newerSource.commit_sha}/${revision}/update-journal.json`)).stage,"verified");
    const questDestination = questPath.slice(2);
    env.files.set(questDestination,"unowned local file");
    const blockedRevision = await original.stageRevision({source:newerSource, manifest:new TextEncoder().encode(newerManifest)});
    assert.equal(blockedRevision.code,"MANAGED_ASSET_DESTINATION_CONFLICT");
    assert.equal(blockedRevision.path,questPath);
    assert.equal(env.files.get(questDestination),"unowned local file");
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    env.files.delete(questDestination);
    const revisedSkill = skillCsv.replace("1,,,ENEMY", "1,Revised,,ENEMY");
    bodies.set(skillPath,revisedSkill);
    const replacingManifest = manifestFor(newerEntries.map(row => row[0] === skillPath
      ? [skillPath,skillKind,revisedSkill] : row));
    const replacing = await original.stageRevision({source:newerSource,
      manifest:new TextEncoder().encode(replacingManifest)});
    assert.equal(replacing.staged,true,JSON.stringify(replacing));
    const nextMarker = {source:newerSource, revision:createHash("sha256").update(replacingManifest).digest("hex"),
      build:"fixture-build", unavailable:[]};
    const control = await opfsDirectory(["cache","game_assets"]);
    env.failures.add(questDestination);
    await assert.rejects(replaceVerifiedAssets(control,nextMarker),/synthetic write failure/);
    env.failures.delete(questDestination);
    assert.equal(await new Blob([env.files.get(skillPath.slice(2))]).text(),skillCsv);
    assert.equal(env.files.has(questDestination),false);
    assert.equal(env.files.has("cache/game_assets/materializing.json"),false);
    assert.deepEqual(env.files.get(markerPath),activeMarker);
    bodies.set(skillPath,skillCsv);
    available.delete(paths[1]);
    available.delete(paths[2]);
    online = false;
    let playerId = null;
    let nameDictionaryGeneration = 1;
    let nameDictionary = [];
    const characterAssets = new SceneAssets();
    characterAssets.assetImportDictionaryGeneration = async () => nameDictionaryGeneration;
    characterAssets.importDictionary = async () => ({
      generationId:nameDictionaryGeneration, text:dictionaryFixture(...nameDictionary),
    });
    const resumed = new GameAssets(core, source, "fixture-build", () => playerId, null, null, characterAssets);
    const local = await resumed.prepare();
    assert.equal(local.failures.length, 2);
    assert.ok(local.failures.every(({kind}) => kind === "missing"));
    assert.deepEqual(local.publication, initial.publication);
    const namesPath = "assets/memorial/json/collection/cut.JSON";
    const characterLabel = async () => (await resumed.characterChoices()).find(entry => entry.character_id === 1001)?.label;
    env.files.set(namesPath, JSON.stringify({unitList:[{charaName:"Unregistered name"}]}));
    let unregisteredReads = 0;
    env.readbacks.set(namesPath, () => { unregisteredReads++; return new Blob(); });
    assert.match(await characterLabel(),/^Character ID 1001\b/);
    assert.equal(unregisteredReads, 0);
    env.readbacks.delete(namesPath);
    nameDictionaryGeneration++;
    nameDictionary = [namesPath.slice(7)];
    env.files.set(namesPath, new Uint8Array([0xff]));
    assert.match(await characterLabel(),/^Character ID 1001\b/);
    let readOversized = false;
    const oversizedNames = new Blob();
    Object.defineProperty(oversizedNames, "size", {value:8_000_001});
    oversizedNames.arrayBuffer = async () => { readOversized = true; return new ArrayBuffer(0); };
    env.readbacks.set(namesPath, oversizedNames);
    assert.match(await characterLabel(),/^Character ID 1001\b/);
    assert.equal(readOversized,false);
    env.readbacks.delete(namesPath);
    env.files.set(namesPath, '{"unitList":[{"charaName":"A","charaName":"B"}]}');
    assert.match(await characterLabel(),/^Character ID 1001\b/);
    env.files.set(namesPath, JSON.stringify({unitList:[{charaName:"Fixture name"}]}));
    assert.match(await characterLabel(),/^Fixture name \/ ID 1001\b/);
    const rankPath = "assets/memorial/json/collection/1001.JSON";
    const rankText = JSON.stringify({rank:"NORMAL"});
    nameDictionaryGeneration++;
    nameDictionary.push(rankPath.slice(7));
    env.files.set(rankPath, rankText);
    assert.equal(await resumed.characterRarity(1001, characterAssets), 0);
    await recordAssetVerification({import_id:1, original_filename:"1001.json",
      dictionary_generation_id:nameDictionaryGeneration, approved_at:1}, [{destination_path:"./" + rankPath,
      new_size_bytes:rankText.length, new_sha256:createHash("sha256").update(rankText).digest("hex")}]);
    const verifiedRank = new Blob([rankText]);
    const readRank = verifiedRank.arrayBuffer.bind(verifiedRank);
    let rankReads = 0;
    verifiedRank.arrayBuffer = () => { rankReads++; return readRank(); };
    verifiedRank.slice = () => assert.fail("Verified JSON should not be read again for hashing");
    env.readbacks.set(rankPath, verifiedRank);
    assert.equal(await resumed.characterRarity(1001, characterAssets), 0);
    assert.equal(rankReads, 1);
    env.readbacks.delete(rankPath);
    await recordAssetVerification({import_id:1, original_filename:"1001.json",
      dictionary_generation_id:nameDictionaryGeneration, approved_at:1}, [{destination_path:"./" + rankPath,
      new_size_bytes:rankText.length, new_sha256:"b".repeat(64)}]);
    assert.equal(await resumed.characterRarity(1001, characterAssets), undefined);
    env.files.delete(rankPath);
    const requestLock = navigator.locks.request;
    try {
      navigator.locks.request = async () => { throw new DOMException("Lock unavailable", "SecurityError"); };
      env.readbacks.set(namesPath, () => assert.fail("Names must not be read outside the storage lock"));
      assert.match(await characterLabel(),/^Character ID 1001\b/);
    } finally {
      navigator.locks.request = requestLock;
      env.readbacks.delete(namesPath);
    }
    nameDictionaryGeneration++;
    nameDictionary = [];
    env.readbacks.set(namesPath, () => { unregisteredReads++; return new Blob(); });
    assert.match(await characterLabel(),/^Character ID 1001\b/);
    assert.equal(unregisteredReads, 0);
    env.readbacks.delete(namesPath);
    env.files.delete(namesPath);
    const installedTable = paths[0].slice(2);
    const savedTable = env.files.get(installedTable);
    assert.notEqual(savedTable,undefined);
    env.files.delete(installedTable);
    const missingLocal = await new GameAssets(core, source, "fixture-build").prepare();
    assert.equal(missingLocal.failures.find(({path}) => path === paths[0])?.kind,"missing");
    env.files.set(installedTable,savedTable);
    assert.equal((await resumed.prepareCharacterFallback(staticEntry)).ok, true);
    const {signal} = new AbortController();
    const admission = new SceneAssets().trackAdmissionAssets(signal);
    const fallback = await resumed.readCharacterFallbackImage({
      signal, registerAssetCheck:admission.registerAssetCheck,
    });
    assert.equal(fallback.ok,true,JSON.stringify(fallback));
    assert.equal((await admission.verify()).ok,true);
    assert.equal(fallback.value.closed,false);
    assert.ok(decodedImages.slice(0,-1).every(image => image.closed));
    fallback.value.close();
    const fallbackCopy = [...env.files.keys()].find(path => path.endsWith("/" + pngHash));
    assert.ok(fallbackCopy);

    env.files.set(fallbackPathInOpfs,Buffer.alloc(png.length));
    assert.equal((await admission.verify()).diagnostic,"hash_mismatch");
    assert.equal(admission.active(),false);
    admission.close();
    assert.equal((await resumed.readCharacterFallbackImage()).diagnostic,"hash_mismatch");
    env.files.set(fallbackPathInOpfs,savedImage);
    assert.deepEqual(resumed.gachaReady("rare", 0).blockers, ["unavailable_gacha_table"]);
    assert.equal((await resumed.quoteDraw("rare", 0, 1)).ok, false);
    const funded = resumed.initialEconomyState();
    assert.equal(funded.ok,true);
    const modelDigest = "a".repeat(64);
    const names = ["FixtureArmature"];
    const modelFile = "./assets/models/fixture.ExportJson";
    const modelBytes = new TextEncoder().encode(JSON.stringify({config_file_path:[],
      armature_data:[{name:names[0],bone_data:[{name:"root",display_data:[]}]}],
      animation_data:[{name:names[0],mov_data:[{name:"wait",dr:1}]}],
    }));
    const modelAssets = {bytes:async () => ({bytes:modelBytes,hash:modelDigest}),paths:async () => []};
    env.held.add("reorsg-quest-run");
    assert.equal((await resumed.loadDisplayModel(17,modelFile,modelAssets)).ok,false);
    env.held.delete("reorsg-quest-run");
    assert.equal((await resumed.loadDisplayModel(17,modelFile,modelAssets)).ok,true);
    const structureHash = createHash("sha256").update(core.structure_model_preimage(
      "client.exportjson.v1",["exportjson"],[modelBytes])).digest("hex");
    const selection = {character_id:1001,orientation:"right",structure_ref:17,armature_name:"FixtureArmature",
      structure_sha256:structureHash};
    const epoch = await generation();
    env.held.add("reorsg-quest-run");
    assert.equal((await saveCharacterDisplaySelection(resumed,selection,epoch)).ok,false);
    assert.equal((await resolveCharacterDisplay(resumed,1001,"right")).value,null);
    env.held.delete("reorsg-quest-run");
    assert.equal((await saveCharacterDisplaySelection(resumed,selection,epoch)).ok,true);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    assert.deepEqual((await readCharacterMovementModel(resumed,1001,"right")).value,
      {file:modelFile,structureRef:17,armatureName:names[0],fingerprint:modelDigest,structureSha256:structureHash});
    assert.equal((await resolveCharacterDisplay(resumed,1001,"left")).value,null);
    const changedModel = {...modelAssets,bytes:async () => ({
      bytes:new TextEncoder().encode(new TextDecoder().decode(modelBytes)+"\n"),hash:"b".repeat(64),
    })};
    assert.equal((await resumed.loadDisplayModel(17,modelFile,changedModel,{restore:true})).ok,false);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    assert.equal(resumed.invalidateDisplayModel(17,{file:modelFile,fingerprint:"b".repeat(64),
      structureSha256:structureHash}).ok,true);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    assert.equal(resumed.invalidateDisplayModel(17).ok,true);
    assert.equal((await resolveCharacterDisplay(resumed,1001,"right")).value,null);
    assert.equal((await readCharacterMovementModel(resumed,1001,"right")).value,null);
    const restarted = new GameAssets(core, source, "fixture-build");
    await restarted.prepare();
    assert.equal((await resolveCharacterDisplay(restarted,1001,"right")).value,null);
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets)).ok,false);
    const enemySettings = "settings/enemy_display_selections.json";
    env.files.set(enemySettings,JSON.stringify({schema_version:1,selections:[{
      quest_id:1,enemy_id:2,orientation:"left",structure_ref:17,armature_name:names[0],
      structure_sha256:"b".repeat(64),
    }]}));
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets,{restore:true})).ok,false);
    env.files.set(enemySettings,JSON.stringify({schema_version:1,selections:[{
      quest_id:1,enemy_id:2,orientation:"left",structure_ref:17,armature_name:"missing armature",
      structure_sha256:selection.structure_sha256,
    }]}));
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets,{restore:true})).ok,false);
    env.files.delete(enemySettings);
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets,{restore:true,expectedHash:"b".repeat(64)})).ok,false);
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets,{restore:true,
      expectedSelection:{...selection,orientation:"left"}})).ok,false);
    assert.equal((await restarted.loadDisplayModel(17,modelFile,modelAssets,{restore:true,expectedSelection:selection})).ok,true);
    assert.deepEqual((await resolveCharacterDisplay(restarted,1001,"right")).value,selection);
    assert.equal((await resumed.loadDisplayModel(17,modelFile,modelAssets,{restore:true})).ok,true);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    env.held.add("reorsg-quest-run");
    assert.equal((await removeCharacterDisplaySelection(resumed,1001,"right",epoch)).ok,false);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    env.held.delete("reorsg-quest-run");
    const outdatedSelection = {...selection,structure_sha256:"b".repeat(64)};
    assert.equal((await removeCharacterDisplaySelection(resumed,1001,"right",epoch,undefined,outdatedSelection)).ok,false);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    let visibleChecks = 0;
    const stillVisible = () => ++visibleChecks === 1;
    assert.equal((await removeCharacterDisplaySelection(resumed,1001,"right",epoch,stillVisible,selection)).ok,false);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    visibleChecks = 0;
    const visibleUntilWrite = () => ++visibleChecks <= 2;
    assert.equal((await removeCharacterDisplaySelection(resumed,1001,"right",epoch,visibleUntilWrite,selection)).ok,false);
    assert.deepEqual((await resolveCharacterDisplay(resumed,1001,"right")).value,selection);
    assert.equal((await removeCharacterDisplaySelection(resumed,1001,"right",epoch,undefined,selection)).ok,true);
    assert.equal((await resolveCharacterDisplay(resumed,1001,"right")).value,null);
    env.records.set("state", {...funded.value, auto_sale_lock_min_rank:null,
      balances:{...funded.value.balances,3:100}});
    nameDictionaryGeneration++;
    for (const [id, rank] of [[1001,"RARE"],[1002,"SUPER RARE"],[1003,"SUPER SUPER RARE"],[1004,"ULTRA RARE"],[1005,"RARE"]]) {
      const path = `assets/memorial/json/collection/${id}.json`;
      const content = JSON.stringify({rank});
      if (!nameDictionary.includes(path.slice(7))) nameDictionary.push(path.slice(7));
      env.files.set(path,content);
      await recordAssetVerification({import_id:id,original_filename:`${id}.json`,dictionary_generation_id:nameDictionaryGeneration,approved_at:1},
        [{destination_path:"./"+path,new_size_bytes:content.length,new_sha256:createHash("sha256").update(content).digest("hex")}]);
    }
    if (!nameDictionary.includes(namesPath.slice(7))) nameDictionary.push(namesPath.slice(7));
    env.files.set(namesPath, JSON.stringify({unitList:Array.from({length:5}, (_, index) => ({charaName:`Fixture ${index + 1}`}))}));
    const helpers = await resumed.randomQuestHelpers();
    assert.equal(helpers.ok,true,JSON.stringify(helpers));
    assert.equal(helpers.value.length,10);
    for (const helper of helpers.value) {
      assert.ok([1003,1004].includes(helper.character_id));
      assert.equal(helper.level,99);
      assert.equal(helper.awakening_count,3);
      assert.deepEqual(helper.ability_ids,[0,0]);
      assert.deepEqual(helper.follower_character_ids,[0,0]);
      assert.equal(helper.skill_allowed,false);
    }
    assert.equal((await prepareOfflineEconomy(null)).inventory.ok,true);
    assert.equal((await resumed.quoteDraw("normal", 0, 10)).ok, false);
    assert.equal(env.records.get("state").next_gacha_operation_id, 1);
    assert.equal(env.records.get("state").balances[3], 100);
    const originalPlayerId = "9223372036854775808";
    playerId = originalPlayerId;
    const confirmed = await resumed.quoteDraw("normal", 0, 1);
    assert.equal(confirmed.ok,true,JSON.stringify(confirmed));
    assert.equal(confirmed.value.capacity.cost,100);
    assert.equal((await resumed.saveDraw("normal", 0, 1, {...confirmed.value, capacity:null})).code,
      "GACHA_QUOTE_CHANGED");
    assert.equal((await resumed.saveDraw("normal", 1, 1, confirmed.value)).code,"GACHA_QUOTE_CHANGED");
    assert.equal((await resumed.saveDraw("normal", 0, 10, confirmed.value)).code,"GACHA_QUOTE_CHANGED");
    const expired = await resumed.saveDraw("normal", 0, 1, confirmed.value, () => false);
    assert.match(expired.error,/操作画面が変更されました/);
    assert.equal(env.records.get("state").next_gacha_operation_id,1);
    const saved = await resumed.saveDraw("normal", 0, 1, confirmed.value);
    assert.equal(saved.ok,true,JSON.stringify(saved));
    assert.equal(saved.value.player_id,originalPlayerId);
    assert.equal(saved.value.seed, (BigInt(saved.value.time_us) ^ BigInt(originalPlayerId)).toString());
    assert.equal(saved.value.table_sha256,createHash("sha256").update(table).digest("hex"));
    assert.equal(saved.value.table_path,"./assets/gacha/gacha_normal_0.json");
    assert.equal(saved.value.manifest_sha256,createHash("sha256").update(manifest).digest("hex"));
    assert.equal(env.records.get("state").balances[3],0);
    const inventory = JSON.parse(env.files.get("settings/gacha/owned_characters.json"));
    assert.deepEqual(inventory[0], {owned_instance_id:1, character_id:1001, level:1, limit_break:0});
    assert.deepEqual(inventory[1], {...saved.value.awarded[0], level:1, limit_break:0});
    online = true;
    available.add(paths[1]);
    const savedCheckpoint = '{"quest_id":1,"quest_run_id":1}';
    env.files.set(".cache/quest.json",savedCheckpoint);
    const filled = await resumed.prepare({redownload:true});
    assert.equal(env.files.get(".cache/quest.json"),savedCheckpoint);
    assert.equal(filled.failures.length, 1);
    assert.deepEqual(filled.publication, {stored:entries.length - 1, total:entries.length});
    assert.equal(resumed.gachaReady("rare", 0).ok, true);
    const installedNormal = paths[0].slice(2);
    env.files.delete(installedNormal);
    const repaired = await resumed.prepare({redownload:true});
    assert.deepEqual(repaired.publication, filled.publication);
    assert.equal(repaired.failures[0].path, paths[2]);
    assert.equal(await new Blob([env.files.get(installedNormal)]).text(), distinctTables[0]);
    assert.equal(env.files.get(".cache/quest.json"),savedCheckpoint);
    env.files.delete(".cache/quest.json");
    available.delete(paths[1]);
    assert.equal((await resumed.prepare({redownload:true})).failures.length, 2);
    assert.equal(resumed.gachaReady("rare", 0).ok, true);
    online = false;
    const beforeSwitch = env.files.get(markerPath);
    let newBuild = new GameAssets(core, newerSource, "updated-client-build", () => null,
      {manifest:new TextEncoder().encode(replacingManifest)}, null, characterAssets);
    env.files.set(".cache/quest.json","synthetic pending checkpoint");
    assert.equal((await newBuild.prepare()).kind,"deferred");
    assert.deepEqual(env.files.get(markerPath),beforeSwitch);
    env.files.delete(".cache/quest.json");
    const switched = await newBuild.prepare();
    assert.equal(switched.ok,true,JSON.stringify(switched));
    assert.equal(newBuild.questReady(1).ok,true);
    const summaryMember = (id, followers = [0,0]) => ({character_id:id,position_no:1,
      ability_ids:[0,0],follower_character_ids:followers});
    const baseSummary = newBuild.questPartySummary([summaryMember(1003)]).value;
    const followerSummary = newBuild.questPartySummary([summaryMember(1002)]).value;
    const equippedSummary = newBuild.questPartySummary([summaryMember(1003,[1002,0])]).value;
    for (const field of ["hp","attack","defense"])
      assert.equal(Math.fround(equippedSummary[field]), Math.fround(baseSummary[field] + Math.fround(followerSummary[field] * Math.fround(.1))));
    assert.equal(equippedSummary.bp,baseSummary.bp);
    assert.equal(await new Blob([env.files.get(skillPath.slice(2))]).text(),revisedSkill);
    assert.equal(JSON.parse(env.files.get(markerPath)).revision,nextMarker.revision);
    const startQuest = options => newBuild.startQuestWave(1, async () => ({ok:true,value:{
      party_snapshot:{formation_id:1,members:[{character_id:1001,position_no:1,ability_ids:[0,0],follower_character_ids:[0,0]}]},
      party_revision:1,settings:{auto_mode:"manual",speed_multiplier:1},
    }}), options);
    const nextRunId = env.records.get("state").next_run_id;
    const emptyCheckpoint = ".cache/quest.json";
    const checkpointJournal = ".cache/quest.write.json";
    env.files.set(emptyCheckpoint, "");
    env.files.set(checkpointJournal, JSON.stringify({
      schema_version:1, previous_sha256:null, next_sha256:createHash("sha256").update("staged").digest("hex"),
    }));
    assert.deepEqual((await readQuestRecovery()).value, {kind:"home"});
    assert.equal(env.files.has(emptyCheckpoint), false);
    assert.equal(env.files.has(checkpointJournal), false);
    assert.equal(env.records.get("state").next_run_id, nextRunId);
    const noClock = () => assert.fail("Rejected Quest admission must not read the start clock");
    assert.equal((await startQuest({current:() => false, readClock:noClock})).ok,false);
    assert.equal((await startQuest({verifyParty:async () => ({ok:false,code:"QUEST_PARTY_CONFLICT"}),
      readClock:noClock})).code,"QUEST_PARTY_CONFLICT");
    const failedPreparation = {ok:false, error:"Presentation resources unavailable"};
    const rejected = await startQuest({beforeAllocation(plan, current) {
      assert.equal(current(), true);
      assert.equal(plan.questId, 1);
      assert.deepEqual(plan.characters, [1001]);
      assert.equal(env.records.get("state").next_run_id, nextRunId);
      return failedPreparation;
    }, readClock:noClock});
    assert.equal(rejected, failedPreparation);
    assert.equal(env.files.has(emptyCheckpoint), false);
    assert.equal(env.records.get("state").next_run_id,nextRunId);
    let clockReads = 0;
    const stages = [];
    const started = await startQuest({setStage:(_message, stage) => stages.push(stage), beforeAllocation:async () => {
      stages.push("presentation_resources");
      return {ok:true};
    }, readClock:() => {
      clockReads++;
      assert.equal(env.records.get("state").next_run_id, nextRunId + 1);
      return 1000000n;
    }});
    assert.equal(started.ok,true,JSON.stringify(started));
    assert.equal(clockReads,1);
    assert.deepEqual(stages, ["quest_data_validation", "quest_start_inputs", "presentation_resources",
      "quest_wave_preparation", "quest_checkpoint_save"]);
    await started.value.storage.release();
    started.value.wave.free();
    const checkpoint = (await readQuestRecovery()).value.checkpoint;
    const questDigest = createHash("sha256").update(validQuest).digest("hex");
    const stagedQuest = `cache/game_assets/${newerSource.commit_sha}/${nextMarker.revision}/${questDigest}`;
    const stagedQuestBytes = env.files.get(stagedQuest);
    assert.equal(env.files.delete(stagedQuest),true);
    assert.equal((await newBuild.verifyQuestCheckpoint(checkpoint)).ok,true);
    const installedQuestBytes = env.files.get(questDestination);
    assert.equal(env.files.delete(questDestination),true);
    const missingInput = await newBuild.verifyQuestCheckpoint(checkpoint);
    assert.equal(missingInput.kind,"missing");
    assert.equal(missingInput.path,questPath);
    assert.equal((await readQuestRecovery()).value.checkpoint,checkpoint);
    online = true;
    for (const path of [paths[1], paths[2]]) available.add(path);
    bodies.set(skillPath,revisedSkill);
    const beforeRepair = env.files.get(markerPath);
    interruptedTransfers.add(questPath);
    const unavailableQuest = await newBuild.prepare({redownload:true});
    interruptedTransfers.delete(questPath);
    assert.equal(unavailableQuest.kind,"network");
    assert.equal(unavailableQuest.path,questPath);
    assert.deepEqual(env.files.get(markerPath),beforeRepair);
    assert.equal((await readQuestRecovery()).value.checkpoint,checkpoint);
    const repairedQuest = await newBuild.prepare({redownload:true});
    assert.equal(repairedQuest.ok,true,JSON.stringify(repairedQuest));
    assert.equal(await new Blob([env.files.get(stagedQuest)]).text(),await new Blob([stagedQuestBytes]).text());
    assert.equal(await new Blob([env.files.get(questDestination)]).text(),await new Blob([installedQuestBytes]).text());
    assert.equal((await readQuestRecovery()).value.checkpoint,checkpoint);
    online = false;
    const playSavedWave = async expectedWave => {
      const recovery = await readQuestRecovery();
      assert.equal(recovery.value.kind,"resume_confirmation");
      const checkpoint = JSON.parse(recovery.value.checkpoint);
      assert.equal(checkpoint.resume_wave_index,expectedWave);
      assert.equal(checkpoint.ally_states[0].state.act_time_enabled,true);
      let active = {scene:"fixture_home"};
      let wave;
      let presentedAttacks = 0;
      let resultDisplays = 0;
      const idle = {action_idle:true,effects_idle:true,living_units_idle:true};
      const mounted = [];
      const prepare = questBattleEntry({
        scene:"fixture_battle", currentScene:() => active,
        enterScene: scene => { active = {scene}; return {ok:true}; },
        mount: (id, fieldWave) => { mounted.push([id,fieldWave.wave_index()]); return {ok:true}; },
        fieldReadiness:() => idle,
        display:{
          readiness:() => ({turn_update_pending:false,reactions_pending:false,...idle}),
          waveState:async () => {},clear:async () => {},retire:async () => {},waitForForeground:async () => {},
          normal:async (_action,_plan,hit) => { presentedAttacks++; return hit(0); },
        },
      });
      const continued = await enterQuestSession({
        acquire:() => newBuild.resumeQuestWave(recovery.checkpointDigest), prepare,
        attach: (session, display) => {
          wave = session.wave;
          return new QuestBattleController(newBuild,session,display,{
            receive:(reward, current) => updateQuestReward(reward.quest_run_id, false, null, current),
            clear:() => {
            resultDisplays++;
            return resultDisplays === 1 ? {ok:false,error:"synthetic reward display failure"} : {ok:true};
          }});
        },
        current:() => active.scene === "fixture_battle", canEnter:() => active.scene === "fixture_home",
        activateClock: current => newBuild.activateQuestClock(current),
        detachClock: current => newBuild.detachQuestClock(current),
      });
      assert.equal(continued.ok,true,JSON.stringify(continued));
      const battle = continued.value;
      try {
        assert.equal(wave.wave_index(),expectedWave);
        const ally = JSON.parse(wave.presentation_roster()).find(unit => unit.ally);
        assert.equal(ally.arms_type,1);
        wave.advance_wait(60);
        const queued = newBuild.selectQuestAction(wave,{kind:"normal",instance_id:ally.instance_id});
        assert.equal(queued.ok,true,JSON.stringify(queued));
        assert.equal((await battle.update({select:false})).value,"normal",
          JSON.stringify({queued, battle:JSON.parse(wave.battle_view())}));
        assert.equal(presentedAttacks,1);
        assert.equal((await battle.update()).ok,true);
        if (expectedWave === 1) env.failures.add("quest:state");
        let outcome = await battle.update();
        if (expectedWave === 1) {
          env.failures.delete("quest:state");
          assert.equal(outcome.ok,false);
          assert.equal(battle.canRetryWaveEnd,true);
          assert.equal(battle.acceptsInput,false);
          assert.deepEqual(mounted,[[1,1]]);
          const saved = env.records.get("state").quest_checkpoint;
          assert.equal(JSON.parse(saved).resume_wave_index,1);
          outcome = await battle.update();
          assert.equal(battle.acceptsInput,true);
          assert.equal(presentedAttacks,1);
        }
        if (expectedWave === 2) {
          assert.equal(outcome.ok,false);
          assert.equal(battle.canRetryWaveEnd,true);
          assert.equal(battle.completed,false);
          const durable = await readQuestRecovery();
          assert.equal(durable.value.kind,"reward");
          assert.equal(durable.value.result.reward_applied,true);
          outcome = await battle.update();
          assert.equal(resultDisplays,2);
          assert.deepEqual(outcome.value.reward,durable.value.result);
        }
        assert.equal(outcome.ok,true,JSON.stringify(outcome));
        assert.deepEqual(mounted, expectedWave === 1 ? [[1,1],[1,2]] : [[1,2]]);
        return outcome.value;
      } finally {
        await battle.dispose();
      }
    };
    assert.equal(await playSavedWave(1),"next_wave");
    const originalGold = env.records.get("state").balances[2];
    const cleared = await playSavedWave(2);
    assert.equal(cleared.kind,"quest_clear");
    const {reward:receipt} = cleared;
    assert.deepEqual(receipt.gold_reward,{item_id:2,count:11});
    assert.deepEqual(receipt.gold_breakdown,{enemy:6,fixed:0,drop:5});
    assert.deepEqual(receipt.fixed_rewards,[{item_id:1,count:55}]);
    assert.deepEqual(receipt.drops,[{item_id:3,count:1100}]);
    assert.deepEqual(env.records.get("state").quest_clear_flags,{"1.json":true});
    const rewardControls = new Map();
    const rewardPanel = {querySelector(selector) {
      const control = {ownerDocument:{createElement:() => ({})},
        replaceChildren(...children) { this.children = children; }};
      rewardControls.set(selector, control);
      return control;
    }};
    let homeVisits = 0;
    const reopenedReward = new QuestRewardView(rewardPanel, id => newBuild.offlineItemLabel(id),
      async () => { homeVisits++; return {ok:true}; });
    const receivedReward = await readQuestRecovery();
    assert.equal(receivedReward.value.kind,"reward");
    assert.equal(receivedReward.value.result.quest_run_id,receipt.quest_run_id);
    assert.equal(receivedReward.value.result.reward_applied,true);
    reopenedReward.show(receivedReward.value.result);
    const rewardAction = rewardControls.get("#offline-quest-reward-action");
    assert.equal(rewardAction.textContent,"閉じる");
    const awardLabels = rewardControls.get("#offline-quest-reward-items").children.map(item => item.textContent);
    assert.ok(awardLabels.some(label => /ゴールド.*11/.test(label)));
    assert.ok(awardLabels.some(label => /騎士ポイント.*1100/.test(label)));
    assert.equal((await updateQuestReward(receipt.quest_run_id,false)).value.reward_applied,true);
    assert.equal(env.records.get("state").balances[2],originalGold + 11);
    await rewardAction.onclick();
    assert.equal(homeVisits,1);
    assert.equal(rewardPanel.hidden,true);
    assert.equal((await readQuestRecovery()).value.kind,"home");
    const receivedEconomy = env.records.get("state");
    assert.deepEqual(receivedEconomy.quest_clear_flags,{"1.json":true});
    assert.equal(receivedEconomy.balances[1],55);
    assert.equal(receivedEconomy.balances[3],1100);
    const ownedCount = records => records.filter(record => record.owned_instance_id > 0).length;
    const initialOwned = ownedCount(receivedEconomy.owned_characters);
    for (const [currency, count, cost] of [["rare",1,5],["rare",10,50],["normal",10,1000],["normal",1,100]]) {
      const quote = await newBuild.quoteDraw(currency, 0, count);
      assert.equal(quote.ok,true,JSON.stringify(quote));
      assert.equal(quote.value.capacity.cost,cost);
      const paid = await newBuild.saveDraw(currency, 0, count, quote.value);
      assert.equal(paid.ok,true,JSON.stringify(paid));
      assert.equal(paid.value.awarded.length,count);
      const reopened = await readOfflineDrawReceipt(paid.value.gacha_operation_id);
      assert.deepEqual(reopened.value,paid.value);
    }
    assert.equal(env.records.get("state").balances[1],0);
    assert.equal(env.records.get("state").balances[3],0);
    const syncedInventory = JSON.parse(env.files.get("settings/gacha/owned_characters.json"));
    assert.equal(ownedCount(syncedInventory),initialOwned + 22);
    assert.deepEqual(syncedInventory,env.records.get("state").owned_characters);
    const nextRun = await startQuest();
    assert.equal(nextRun.ok,true,JSON.stringify(nextRun));
    const durable = (await nextRun.value.storage.readCheckpoint()).value;
    const snapshot = JSON.parse(durable);
    assert.ok(snapshot.quest_run_id > receipt.quest_run_id);
    const startView = JSON.parse(nextRun.value.wave.battle_view());
    nextRun.value.wave.advance_wait(60);
    assert.notDeepEqual(JSON.parse(nextRun.value.wave.battle_view()),startView);
    newBuild.detachQuestClock(nextRun.value.wave);
    nextRun.value.wave.free();
    await nextRun.value.storage.release();
    newBuild = new GameAssets(core, newerSource, "updated-client-build", () => null,
      {manifest:new TextEncoder().encode(replacingManifest)}, null, characterAssets);
    assert.equal((await newBuild.prepare()).ok,true);
    const continuation = await readQuestRecovery();
    assert.equal(continuation.value.kind,"resume_confirmation");
    assert.equal(continuation.value.checkpoint,durable);
    const losing = await newBuild.resumeQuestWave(continuation.checkpointDigest);
    assert.equal(losing.ok,true,JSON.stringify(losing));
    const {storage} = losing.value;
    assert.equal(JSON.parse(losing.value.wave.matches_committed_checkpoint(durable)).ok,true);
    assert.deepEqual(JSON.parse(losing.value.wave.battle_view()),startView);
    env.records.get("state").balances[1] = 2;
    const beforeDefeat = structuredClone(env.records.get("state"));
    let wave = losing.value.wave;
    let defeatActions;
    const defeatBattle = new QuestBattleController(newBuild,losing.value,{
      readiness:() => ({turn_update_pending:false,reactions_pending:false,
        action_idle:true,effects_idle:true,living_units_idle:true}),
      waveState:async () => {},waitForForeground:async () => {},
      restart:async restored => { wave = restored; },
      normal:async (_action,_plan,hit) => hit(0),
    },{defeat:actions => { defeatActions = actions; }});
    const loseWave = async () => {
      wave.advance_wait(60);
      assert.equal((await defeatBattle.update()).value,"normal");
      assert.equal((await defeatBattle.update()).ok,true);
      const result = await defeatBattle.update();
      assert.equal(result.value,"defeat",JSON.stringify(result));
    };
    try {
      assert.equal(newBuild.activateQuestClock(wave).ok,true);
      const activeCatalog = newBuild.status;
      assert.deepEqual(await newBuild.prepare(), activeCatalog);
      assert.equal((await newBuild.prepare({redownload:true})).kind,"deferred");
      assert.equal(newBuild.questBattleView(wave).ok,true);
      const enemyWait = () => JSON.parse(newBuild.activeQuestBattleHud()).enemies[0].remaining_wait_seconds;
      const initialWait = enemyWait();
      assert.ok(initialWait > 0.3);
      newBuild.tickQuestClock(0);
      newBuild.changeActiveQuestOption("speed", 100);
      assert.ok(Math.abs(enemyWait() - (initialWait - 0.1)) < 1e-5);
      newBuild.tickQuestClock(200);
      assert.ok(Math.abs(enemyWait() - (initialWait - 0.3)) < 1e-5);
      const beforeBackground = enemyWait();
      newBuild.setQuestForeground(false);
      newBuild.tickQuestClock(5_000);
      newBuild.setQuestForeground(true);
      newBuild.tickQuestClock(8_000);
      assert.equal(enemyWait(), beforeBackground);
      wave.set_battle_speed(1);
      newBuild.resetQuestClock();
      await loseWave();
      assert.deepEqual(JSON.parse((await storage.readCheckpoint()).value),snapshot);
      assert.equal((await defeatActions.retry()).ok,true);
      const retried = JSON.parse((await storage.readCheckpoint()).value);
      assert.ok(retried.quest_run_id > snapshot.quest_run_id);
      assert.deepEqual(retried,{...snapshot,quest_run_id:retried.quest_run_id});
      await loseWave();
      await defeatBattle.dispose();
      const recoveredDefeat = await readQuestRecovery();
      assert.equal(recoveredDefeat.value.kind,"defeat_confirmation");
      assert.equal(recoveredDefeat.value.result.quest_run_id,retried.quest_run_id);
      assert.equal((await newBuild.resumeQuestWave(recoveredDefeat.checkpointDigest)).ok,false);
      const nextRetryId = env.records.get("state").next_run_id;
      const prepareRetry = questBattleEntry({
        scene:"quest/quest_battle", currentScene:() => ({scene:"user/home"}),
        enterScene:async () => ({ok:false,error:"BGM preparation failed"}),
        stageField:() => assert.fail("Unprepared Scene must not stage the field"),
      });
      const rejectedRetry = await enterQuestSession({
        acquire:current => newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest, current),
        prepare:prepareRetry, canEnter:() => true, deferAcquisition:true,
      });
      assert.equal(rejectedRetry.error,"BGM preparation failed");
      assert.equal((await newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest, () => false)).ok,false);
      const resourceFailure = await newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest, () => true,
        (_plan, current, wave) => {
          assert.equal(current(), true);
          assert.equal(wave.wave_index(), recoveredDefeat.value.result.wave_index);
          assert.equal(env.records.get("state").next_run_id, nextRetryId);
          return {ok:false, error:"Retry resources unavailable"};
        });
      assert.equal(resourceFailure.error, "Retry resources unavailable");
      assert.equal(env.records.get("state").next_run_id,nextRetryId);
      assert.deepEqual(await readQuestRecovery(),recoveredDefeat);
      const beforeRetry = structuredClone(env.records.get("state"));
      env.failures.add("quest:state");
      const interruptedRetry = await newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest);
      assert.equal(interruptedRetry.ok,false);
      assert.deepEqual(env.records.get("state"),beforeRetry);
      env.failures.delete("quest:state");
      const paidRetry = await newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest);
      assert.equal(paidRetry.ok,true,JSON.stringify(paidRetry));
      assert.equal(paidRetry.value.wave.wave_index(), recoveredDefeat.value.result.wave_index);
      paidRetry.value.wave.free();
      await paidRetry.value.storage.release();
      assert.equal((await newBuild.retrySavedQuest(recoveredDefeat.checkpointDigest)).ok,false);
      const verifiedRetry = await readQuestRecovery();
      assert.equal(verifiedRetry.value.kind,"resume_confirmation");
      const next = JSON.parse(verifiedRetry.value.checkpoint);
      assert.ok(next.quest_run_id > retried.quest_run_id);
      assert.deepEqual(next,{...retried,quest_run_id:next.quest_run_id});
      assert.equal((await discardUnavailableCheckpoint(verifiedRetry.checkpointDigest, "defeat_confirmation")).ok,false);
      assert.equal((await discardUnavailableCheckpoint(verifiedRetry.checkpointDigest, "resume_confirmation")).ok,true);
      assert.equal(env.records.get("state").quest_checkpoint,null);
      const afterDefeat = env.records.get("state");
      assert.deepEqual({...afterDefeat.results[retried.quest_run_id],
        return_context:{...beforeDefeat.quest_return_pending,run_id:retried.quest_run_id}},recoveredDefeat.value.result);
      assert.deepEqual(afterDefeat.applied_runs,beforeDefeat.applied_runs);
      assert.deepEqual(afterDefeat.episode_pt_by_character_id,beforeDefeat.episode_pt_by_character_id);
    } finally {
      await defeatBattle.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (imageDecoder) Object.defineProperty(globalThis,"createImageBitmap",imageDecoder);
    else delete globalThis.createImageBitmap;
    if (locationDescriptor) Object.defineProperty(globalThis, "location", locationDescriptor);
    else delete globalThis.location;
    env.restore();
  }
});

test("managed data switch waits for checkpoints and unacknowledged Quest rewards", async () => {
  const env = browser();
  try {
    assert.equal(await questBlocksDataSwitch(), false);
    env.files.set(".cache/quest.json", "synthetic checkpoint");
    assert.equal(await questBlocksDataSwitch(), true);
    env.files.delete(".cache/quest.json");
    const result = {quest_run_id:1, quest_id:1, result_finalized:true, reward_applied:false,
      reward_receipt_acknowledged:false, fixed_rewards:[], drops:[]};
    const state = {initialized:true,story_read_flags:{},quest_clear_flags:{}, balances:{}, next_run_id:2, applied_runs:[], results:{"1":result}};
    env.records.set("state", state);
    assert.equal(await questBlocksDataSwitch(), true);
    env.records.set("state", {...state, applied_runs:[1], quest_clear_flags:{"1.json":true},
      results:{"1":{...result, reward_applied:true, reward_receipt_acknowledged:true}}});
    assert.equal(await questBlocksDataSwitch(), false);
  } finally {
    env.restore();
  }
});

async function checkDictionaryGroupActivation(t, keepAllSources) {
  const env = browser();
  t.after(() => env.restore());
  const hash = text => createHash("sha256").update(text).digest("hex");
  const base = "https://client.invalid/";
  const install = (build, files) => {
    const manifest = JSON.stringify({schema_version:2,client_build_id:build,
      files:[...files].sort(([left],[right]) => left < right ? -1 : 1).map(([path,text]) => ({path:"./" + path,required_for:"client",
        size_bytes:Buffer.byteLength(text),sha256:hash(text)}))});
    return {version:hash(manifest), records:new Map([...files, ["static_manifest.json",manifest]]
      .map(([path,text]) => [base + path,new Response(text)]))};
  };
  const oldHtml = '<meta name="client-build-id" content="7">';
  const newHtml = '<meta name="client-build-id" content="8">';
  const keys = ["exportjson", "hca", "jpg", "plist", "png", "usm"];
  const activeDictionaryPath = "assets/dict/active.json";
  const obsoletePath = "assets/portraits/old.png";
  const obsoleteReplica = "assets/scenes/old.png";
  const retainedTarget = "assets/retained/old.png";
  const oldGroup = "c".repeat(64);
  const sourcePaths = ["portraits/old.png","scenes/old.png","retained/old.png"];
  const nextPaths = ["next/portraits/old.png","next/scenes/old.png",
    ...(keepAllSources ? sourcePaths : ["retained/old.png"])];
  const oldPng = dictionaryFixture(...sourcePaths.map(path => [path,oldGroup]));
  const userBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Z7N0AAAAASUVORK5CYII=", "base64");
  const relocatedPath = "assets/next/portraits/old.png";
  const existingBytes = Buffer.concat([userBytes, Buffer.from([0])]);
  const replica = "assets/next/scenes/old.png";
  const group = "a".repeat(64);
  const otherGroup = "b".repeat(64);
  const oldFiles = Object.fromEntries(keys.map(key => [key, {sha256:hash(emptyDictionary), sizeBytes:emptyDictionary.length}]));
  oldFiles.png = {sha256:hash(oldPng), sizeBytes:Buffer.byteLength(oldPng)};
  const oldDictionary = {generationId:1, validationLevel:"digest_verified", files:oldFiles};
  const nextPng = dictionaryFixture(...nextPaths.map(path => [path,group]), ["other/old.png",otherGroup]);
  const nextFiles = {...oldFiles, png:{sha256:hash(nextPng), sizeBytes:Buffer.byteLength(nextPng)}};
  const nextDictionary = {generationId:2, validationLevel:"digest_verified", files:nextFiles};
  for (const key of keys) {
    env.files.set(`assets/dict/generations/1/${key}/assets_dict.json`, key === "png" ? oldPng : emptyDictionary);
    env.files.set(`assets/dict/generations/2/${key}/assets_dict.json`, key === "png" ? nextPng : emptyDictionary);
  }
  const first = await activateDictionaryGeneration(oldDictionary, {
    commitSha:"a".repeat(40), releaseTag:null, baseActiveRevision:null,
  });
  env.files.set(obsoletePath,userBytes);
  env.files.set(obsoleteReplica,userBytes);
  env.files.set(retainedTarget,userBytes);
  await recordAssetVerification({
    import_id:1, original_filename:"old.png", dictionary_generation_id:1, candidate_group_sha256:oldGroup, approved_at:1,
  }, [obsoletePath,obsoleteReplica,retainedTarget].map(path => ({
    destination_path:"./" + path,new_sha256:hash(userBytes),new_size_bytes:userBytes.length,
  })));
  const activeDictionary = async () => JSON.parse(await new Blob([env.files.get(activeDictionaryPath)]).text());
  const source = {schema_version:2, commit_sha:"b".repeat(40), release_tag:null};
  const metadata = {schema_version:1, files:keys.map(key => ({
    path:`./assets/dict/${key}/assets_dict.json`, kind:"asset_dictionary",
    sha256:nextFiles[key].sha256, size_bytes:nextFiles[key].sizeBytes,
  }))};
  const title = "{}";
  const old = install(7,new Map([["index.html",oldHtml]]));
  const next = install(8,new Map([["index.html",newHtml],["pkg/game.wasm","new boot module"],
    ["game_assets_manifest.json", JSON.stringify(metadata)], ["game_assets_source.json", JSON.stringify(source)],
    ["assets/scene/scene_index.json", JSON.stringify({scenes:[{scene_name:"title", scene_id:createHash("sha256").update("title").digest().readUIntBE(0, 6), path:"./assets/scene/title.json"}]})],
    ["assets/scene/title.json", title]]));
  const activeUrl = base + "active";
  const oldName = "reorsg-static-" + old.version;
  const control = new Map([[activeUrl,new Response(oldName)]]);
  const stores = new Map([["reorsg-active",control],[oldName,old.records],
    ["reorsg-staging-" + next.version,next.records]]);
  let accepted = false;
  let titleChecks = 0;
  let activationRequests = 0;
  let operatorAllowsUpdate = false;
  const candidate = {generation:nextDictionary,
    async validateTitle(bytes, record) {
    assert.equal(new TextDecoder().decode(bytes), title);
    assert.equal(record.generation_id, 2);
    assert.deepEqual(await activeDictionary(), first);
    assert.deepEqual(Buffer.from(env.files.get(relocatedPath)),existingBytes);
    assert.equal(env.files.has(replica),false);
    titleChecks++;
    return {ok:true};
  }};
  navigator.serviceWorker = {ready:Promise.resolve({active:{postMessage(message,[port]) {
    assert.equal(env.files.has(obsoletePath),true);
    assert.equal(env.files.has(`cache/obsolete_assets/${message.operationId}/portraits/old.png`),false);
    activationRequests++;
    if (accepted) control.set(activeUrl,new Response("reorsg-static-" + message.version));
    port.postMessage({ok:accepted});
    port.close();
  }}})};
  const globals = {
    location:new URL(base),
    fetch:async (_url, options) => {
      assert.equal(options.headers["X-ReORSG-Update-Policy"], "1");
      return new Response(`schema_version: 2\nauto_update_default: false\nupdate_asset_dictionary: ${operatorAllowsUpdate}\n`);
    },
    createImageBitmap:async () => ({close() {}}),
    DOMParser:class {parseFromString(text) {
      return {querySelector:() => ({content:/content="(\d+)"/.exec(text)?.[1]})};
    }},
    caches:{async open(name) {
      if (!stores.has(name)) stores.set(name,new Map());
      const records = stores.get(name);
      return {match:async key => records.get(String(key))?.clone(),
        put:async (key,value) => records.set(String(key),value.clone()),
        delete:async key => {
          if (name === "reorsg-active" && String(key).endsWith("/static-update-journal"))
            assert.equal(env.held.has("reorsg-static-activation"),true);
          return records.delete(String(key));
        }};
    }},
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(() => previous ? Object.defineProperty(globalThis,name,previous) : delete globalThis[name]);
  }
  env.files.set("game/index.html",oldHtml);
  env.files.set(".cache/quest.json","pending checkpoint");
  assert.equal((await activateStagedDistribution(next.version,8,candidate)).kind,"deferred");
  env.files.delete(".cache/quest.json");
  for (const lock of ["reorsg-quest-run", "offline-economy-write", "reorsg-quest-party"]) {
    env.held.add(lock);
    assert.equal((await activateStagedDistribution(next.version,8,candidate)).code, "STORAGE_BUSY");
    assert.equal(await control.get(activeUrl).clone().text(), oldName);
    env.held.delete(lock);
  }
  env.files.set(relocatedPath,existingBytes);
  await recordAssetVerification({
    import_id:2, original_filename:"existing.png", dictionary_generation_id:1, candidate_group_sha256:null, approved_at:2,
  }, [{destination_path:"./" + relocatedPath,new_sha256:hash(existingBytes),new_size_bytes:existingBytes.length}]);
  const previousReceipt = await readAssetVerification("./" + relocatedPath);
  const invalidTitle = await activateStagedDistribution(next.version,8,{
    ...candidate, validateTitle:async () => ({ok:false, code:"SCENE_DATA_INVALID"}),
  });
  assert.equal(invalidTitle.code,"SCENE_DATA_INVALID");
  assert.deepEqual(await activeDictionary(),first);
  assert.deepEqual(Buffer.from(env.files.get(relocatedPath)),existingBytes);
  assert.equal(await control.get(activeUrl).clone().text(),oldName);
  const disabled = await activateStagedDistribution(next.version,8,candidate);
  assert.equal(disabled.diagnostic, "operator_dictionary_update_disabled");
  assert.match(gameDataError(disabled), /運営が素材辞書の更新を停止/);
  assert.equal(activationRequests, 0);
  assert.deepEqual(await activeDictionary(), first);
  assert.equal(await control.get(activeUrl).clone().text(), oldName);
  operatorAllowsUpdate = true;
  const stale = await activateStagedDistribution(next.version,8,candidate, () => false);
  assert.equal(stale.diagnostic, "revision_view_changed");
  assert.equal(activationRequests, 0);
  assert.deepEqual(await activeDictionary(), first);
  assert.equal(await control.get(activeUrl).clone().text(), oldName);
  assert.equal((await activateStagedDistribution(next.version,8,candidate)).ok,false);
  assert.equal(titleChecks,3);
  assert.equal(activationRequests,1);
  assert.deepEqual(await activeDictionary(),first);
  assert.deepEqual(Buffer.from(env.files.get(obsoletePath)),userBytes);
  assert.deepEqual(Buffer.from(env.files.get(relocatedPath)),existingBytes);
  assert.deepEqual(await readAssetVerification("./" + relocatedPath),previousReceipt);
  assert.equal([...env.files.keys()].some(path => path.startsWith("cache/obsolete_assets/")),false);
  assert.equal(await new Blob([env.files.get("game/index.html")]).text(),oldHtml);
  assert.equal(env.files.has("game/pkg/game.wasm"),false);
  assert.equal(await control.get(activeUrl).clone().text(),oldName);
  accepted = true;
  assert.equal((await activateStagedDistribution(next.version,8,candidate)).ok,true);
  assert.equal(titleChecks,4);
  assert.equal(activationRequests,2);
  const publishedDictionary = await activeDictionary();
  assert.equal(publishedDictionary.generation_id,2);
  assert.equal(publishedDictionary.commit_sha,source.commit_sha);
  assert.equal(env.files.has(obsoletePath),true);
  assert.deepEqual(Buffer.from(env.files.get(obsoletePath)),userBytes);
  assert.deepEqual(Buffer.from(env.files.get(obsoleteReplica)),userBytes);
  assert.deepEqual(Buffer.from(env.files.get(relocatedPath)),existingBytes);
  assert.deepEqual(await readAssetVerification("./" + relocatedPath),previousReceipt);
  assert.equal((await readAssetVerification("./" + retainedTarget)).candidate_group_sha256,oldGroup);
  assert.equal(env.files.has(replica),false);
  assert.equal([...env.files.keys()].some(path => path.startsWith("cache/obsolete_assets/")),false);
   assert.equal(await new Blob([env.files.get("game/index.html")]).text(),newHtml);
  assert.equal(await control.get(activeUrl).clone().text(),"reorsg-static-" + next.version);
}

test("staged Client and dictionary switch without moving legacy source assets",
  t => checkDictionaryGroupActivation(t, false));
test("staged dictionary with additional destinations creates no copies",
  t => checkDictionaryGroupActivation(t, true));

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
    const {syncResetParties} = await import("../web/data/local-deletion/local-deletion-files.js");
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
