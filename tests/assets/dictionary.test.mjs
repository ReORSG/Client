import core from "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {webcrypto, createHash} from "node:crypto";
import {projectScene} from "../../web/scene/runtime/scene-schema.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {verifyBuildDictionaryCompatibility} from "../../web/game-data/dictionary/runtime/build-dictionary-compatibility.js";
import {validateCandidateDictionary} from "../../web/data/client-build/candidate-validation-probe.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../../web/game-data/dictionary/release/dictionary-release.js";
import {repairSavedDictionaryRelease} from "../../web/game-data/dictionary/release/dictionary-release-repair.js";
import {selectClientBuild, selectedClientBuild} from "../../web/distribution/build/runtime/client-build-storage.js";

import {emptyDictionaryText, dictionaryText, wireSceneText} from "../support/scene-fixtures.mjs";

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
  const sameHash = createHash("sha256").update("fixture").digest("hex");
  const grouped = {name:"Sample  Image.PNG", sha256:sameHash};
  let first = null;
  let second = "fixture";
  assets.readFile = async parts => {
    if (parts[1] === "dict") return new Blob([parts[2] === "png" ? JSON.stringify({
      directories:["./assets/first","./assets/second","./assets/third"],
      files:{"Sample  Image.PNG":[0],"sample  image.png":[1,2]},
      hash_groups:{"Sample  Image.PNG":{[sameHash]:[0]},"sample  image.png":{[sameHash]:[1],["b".repeat(64)]:[2]}},
    }) : emptyDictionaryText]);
    const content = parts[1] === "first" ? first : parts[1] === "second" ? second : assert.fail("Unexpected hash group");
    if (content === null) throw new DOMException("Missing", "NotFoundError");
    return new Blob([content]);
  };
  await assets.prepareDictionaries();
  assert.equal(await assets.resolveSceneReference(grouped),"./assets/second/sample  image.png");
  first = "changed";
  assert.equal(await assets.resolveSceneReference(grouped),"./assets/second/sample  image.png");
  second = null;
  await assert.rejects(assets.resolveSceneReference(grouped), {supportCode:"SCENE_REQUIRED_ASSET_UNAVAILABLE"});
  await assert.rejects(assets.resolveSceneReference({...reference,sha256:"c".repeat(64)}), /dictionary_scene_hash_unavailable/);
  assets.invalidateDictionaries();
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

test("published dictionaries verify all thirteen files before exposing the runtime snapshot", async t => {
  const assets = new SceneAssets();
  const emptyDictionary = JSON.stringify({directories:[],files:{},hash_groups:{}});
  const documents = new Map(["css","exportjson","hca","html","jpg","js","json","otf","plist","png","ttc","ttf","usm"]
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
    files:Object.fromEntries([...documents].filter(([extension]) => ["exportjson","hca","jpg","plist","png","usm"].includes(extension))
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
    files:["css","exportjson","hca","html","jpg","js","json","otf","plist","png","ttc","ttf","usm"]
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
  const extensions = ["css","exportjson","hca","html","jpg","js","json","otf","plist","png","ttc","ttf","usm"];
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
  assert.equal(requestPaths.filter(path => path.endsWith("/assets_dict.json")).length,extensions.length);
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
