import core from "../support/wasm-core.mjs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {importSelectedAsset, recoverAssetOperations, repairCommittedImportedAsset, repairCommittedImportedAssets,
  requireSettledAssetOperations, withAssetImportJob} from "../../web/asset-import/legacy/asset-operation-recovery.js";
import {LocalDeletion} from "../../web/storage/deletion/local-deletion.js";
import {storeStaticFile, verifyCachedStaticFile} from "../../web/distribution/cache/distribution-files.js";
import {stageClientBuild} from "../../web/distribution/build/update/client-build-candidate.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../../web/game-data/dictionary/release/dictionary-release.js";
import {repairSavedDictionaryRelease} from "../../web/game-data/dictionary/release/dictionary-release-repair.js";
import {checkSavedTitle, prepareStartupGameData} from "../../web/game-data/catalog/startup-game-data.js";
import {checkGameplayEntry} from "../../web/scene/runtime/gameplay-entry.js";
import {prepareStartupDictionaries} from "../../web/game-data/dictionary/runtime/startup-dictionaries.js";
import {allocateLocalId,assetImportTransaction,bindLocalOperationSession,deletionPolicy,generation,guardedWrite,localOperationSession,offlineTransaction,OFFLINE_SAVE_CHANNEL,verifyLocalOperationSession} from "../../web/storage/offline-store.js";
import {acquireQuestLease, acquireQuestSelectionLease, discardUnavailableCheckpoint, questBlocksDataSwitch,
  readQuestRecovery, resumeQuestCheckpoint} from "../../web/quest/storage/quest-storage.js";
import {updateQuestReward} from "../../web/quest/storage/quest-reward-storage.js";
import {GameAssets} from "../../web/game-data/catalog/game-assets.js";
import {selectClientBuild, selectedClientBuild} from "../../web/distribution/build/runtime/client-build-storage.js";
import {retrySavedQuest} from "../../web/quest/storage/quest-retry.js";
import {recoverQuestPartyEdit} from "../../web/quest/party/quest-party-storage.js";
import {QuestBattleController} from "../../web/quest/battle/quest-battle-controller.js";
import {enterQuestSession, questBattleEntry} from "../../web/quest/admission/quest-entry.js";
import {QuestRewardView} from "../../web/quest/results/quest-reward-view.js";
import {publishVerifiedAssets, replaceVerifiedAssets} from "../../web/game-data/managed/managed-asset-publication.js";
import {activateStagedDistribution} from "../../web/distribution/distribution.js";
import {gameDataError} from "../../web/game-data/catalog/game-data-diagnostics.js";
import {collectDistributionFiles} from "../../web/distribution/distribution-downloads.js";
import {assetPolicy, opfsDirectory} from "../../web/shared/io.js";
import {projectBuildMetadata} from "../../web/distribution/manifest/distribution-manifest-projection.js";
import {checkOfflineDrawStorage, normalizeInitialInventory, prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt, readOfflineHomeProgress,
  saveOfflineDraw} from "../../web/economy/offline-economy.js";
import {readCharacterMovementModel, resolveCharacterDisplay, saveCharacterDisplaySelection, removeCharacterDisplaySelection} from "../../web/quest/display-settings/character-display-settings.js";
import {activateDictionaryGeneration} from "../../web/game-data/dictionary/generation/dictionary-activation.js";
import {activeDictionaryMatchesManifest, prepareDictionaryFromRevision,
  repairActiveDictionaryGeneration} from "../../web/game-data/dictionary/generation/dictionary-generation.js";
import {planStaticDictionaryReplacement} from "../../web/game-data/dictionary/generation/dictionary-replacement-plan.js";
import {syncDictionaryPointer} from "../../web/game-data/dictionary/generation/dictionary-pointer.js";
import {readAssetVerification, recordAssetVerification} from "../../web/storage/asset-verification.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../../web/storage/asset-writer-state.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../web/storage/offline-store.js";
import {browser, dictionaryFixture, emptyDictionary} from "../support/storage-fixtures.mjs";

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
  const extensions = ["css","exportjson","hca","html","jpg","js","json","otf","plist","png","ttc","ttf","usm"];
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
      const retryDigest = recoveredDefeat.checkpointDigest;
      const stale = await newBuild.retrySavedQuest("0".repeat(64));
      assert.equal(stale.error,"再挑戦する保存データが更新されました。");
      let checks = 0;
      const expired = await newBuild.retrySavedQuest(retryDigest, () => ++checks < 3);
      assert.equal(expired.error,"クエストの再挑戦操作が更新されました。");
      assert.equal(env.records.get("state").next_run_id,nextRetryId);
      assert.deepEqual(await readQuestRecovery(),recoveredDefeat);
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
      const ineligible = await newBuild.retrySavedQuest(verifiedRetry.checkpointDigest);
      assert.equal(ineligible.error,"再挑戦する保存データが更新されました。");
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

test("saved Quest retry rejects stale or unavailable recovery and releases its lease", async t => {
  const env = browser();
  t.after(() => env.restore());
  const digest = "a".repeat(64);
  const identity = {quest_run_id:1, quest_id:100001, wave_index:1};
  const action = (kind, observed) => JSON.parse(core.quest_recovery_action("retry",
    JSON.stringify([{kind, result:identity}, observed, digest])));
  assert.deepEqual(action("defeat_confirmation", digest), {ok:true,value:identity});
  assert.deepEqual(action("paid_continue", digest), {ok:true,value:identity});
  const changed = "再挑戦する保存データが更新されました。";
  assert.equal(action("defeat_confirmation", "b".repeat(64)).error, changed);
  assert.equal(action("resume_confirmation", digest).error, changed);

  await offlineTransaction(() => ({state:{initialized:true, balances:{}, results:{}, applied_runs:[],
    quest_clear_flags:{}, story_read_flags:{}, quest_checkpoint:null}}), true);
  const context = {readMarker:() => "current"};
  let checks = 0;
  const expired = await retrySavedQuest(context, digest, () => ++checks < 3);
  assert.equal(expired.error,"クエストの再挑戦操作が更新されました。");
  assert.equal(env.held.size,0);
  assert.equal((await retrySavedQuest(context, digest)).error, changed);
  assert.equal(env.held.size,0);
});

test("party recovery clears only the journal verified after the OPFS write", async t => {
  const env = browser();
  t.after(() => env.restore());
  const hash = text => createHash("sha256").update(text).digest("hex");
  const path = "settings/quest_party.json";
  const previous = "{}";
  const party_payload = {
    parties:Array.from({length:8}, (_, index) => ({formation_id:1, members:[], party_id:index+1, party_name:""})),
    revision:2, schema_version:core.quest_party_collection_schema_version(),
  };
  const record = {generation:await generation(), previous_revision:1, owned_unit_settings_revision:1,
    previous_sha256:hash(previous), party_sha256:hash(JSON.stringify(party_payload)), party_payload};
  const state = {next_owned_instance_id:1, owned_unit_settings_revision:1, owned_unit_settings:{},
    owned_characters:Array(9999).fill({owned_instance_id:0, character_id:0, level:0, limit_break:0}),
    quest_party_edit_pending:record};
  env.records.set("state", state);
  env.files.set(path, previous);
  await assert.rejects(offlineTransaction(() => assert.fail("Pending party recovery must block writes"),true),
    {supportCode:"QUEST_PARTY_EDIT_RECOVERY_REQUIRED"});

  const replacement = {...record, previous_sha256:"0".repeat(64)};
  env.beforeWrites.set(path, () => env.records.set("state", {...state, quest_party_edit_pending:replacement}));
  const rejected = await recoverQuestPartyEdit();
  assert.equal(rejected.error,"編成の復旧記録が変更されました。");
  assert.deepEqual(env.records.get("state").quest_party_edit_pending,replacement);
  assert.equal(env.held.size,0);

  env.beforeWrites.delete(path);
  assert.equal((await recoverQuestPartyEdit()).ok,true);
  assert.equal(Object.hasOwn(env.records.get("state"), "quest_party_edit_pending"),false);
  assert.deepEqual(JSON.parse(await new Blob([env.files.get(path)]).text()),party_payload);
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
