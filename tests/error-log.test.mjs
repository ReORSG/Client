import assert from "node:assert/strict";
import test from "node:test";
import {File as NodeFile} from "node:buffer";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createContext, runInContext} from "node:vm";
import core from "./wasm-core.mjs";
import {assetPolicy} from "../web/shared/io.js";
import {checkDistributionRevision, readDistributionManifest} from "../web/data/distribution/distribution-metadata.js";
import {checkPublishedClientBuild, readFixedClientBuild} from "../web/data/client-build/client-build-manifests.js";
import {projectBuildMetadata} from "../web/data/distribution/distribution-manifest-projection.js";
import {applyPublishedDictionary} from "../web/data/dictionary/dictionary-release-apply.js";
import {discoverStartupUpdates, startStartupManifestRequest} from "../web/data/client-build/client-build-discovery.js";
import {installClientBuildUpdate} from "../web/data/client-build/client-build-update.js";
import {selectClientBuild} from "../web/data/client-build/client-build-storage.js";
import {resolveStartupBuild} from "../web/data/client-build/client-build-startup.js";
import {staticInventory} from "../web/data/distribution/distribution-files.js";
import {bootstrapRecoveryUrl, distributionBaseUrl} from "../web/shared/distribution-url.js";
import {createErrorEvent} from "../web/shared/error-log-event.js";
import {appendLogLine, initializeLogFile, snapshotLog} from "../web/shared/error-log-storage.js";
import {installErrorLogExport} from "../web/shared/error-log-export.js";
import {reportError, startErrorLog} from "../web/shared/error-log.js";
import {SceneView} from "../web/scene/scene-view.js";
import {createStartupProgress, showStartupRecovery} from "../web/data/startup/startup-recovery-ui.js";
import {validateCandidateSources} from "../web/data/client-build/candidate-validation-probe.js";
import {validateStaticSources} from "../web/data/distribution/static-source-validation.js";
import {validateIsolatedCandidate} from "../web/data/client-build/staging/isolated-candidate-validation.js";

test("normal Client startup requires the fixed Build selected by durable state", async t => {
  const root = "https://client.test/play/";
  const active = {id:42, manifestHash:"a".repeat(64), active_revision:3,
    dictionary:{generation_id:6, dictionary_version:4, manifest_sha256:"c".repeat(64)}};
  const redirects = [];
  let persisted = {};
  let status = {ok:true, active, pending:false};
  const globals = {
    location:{href:root + "builds/42/index.html", replace:url => redirects.push(url)},
    indexedDB:{},
    navigator:{serviceWorker:{controller:{postMessage(message, [port]) {
      assert.equal(message.type, "client-build-status");
      port.postMessage(status);
      port.close();
    }}}},
    reorsgClientBuildState:async () => persisted,
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
    Object.defineProperty(globalThis, name, {value, configurable:true});
  }
  assert.equal((await resolveStartupBuild(42)).startupCode, "CLIENT_BUILD_ACTIVE_MISSING");
  assert.deepEqual(redirects, [root]);
  persisted = {active:{...active, id:41}};
  assert.equal((await resolveStartupBuild(42)).startupCode, "CLIENT_BUILD_MISMATCH");
  persisted = {active};
  status = {...status, active:{...active, manifestHash:"b".repeat(64)}};
  assert.equal((await resolveStartupBuild(42)).startupCode, "CLIENT_BUILD_MISMATCH");
  for (const changed of [
    {...active, active_revision:4},
    {...active, dictionary:{...active.dictionary, generation_id:7}},
    {...active, dictionary:{...active.dictionary, manifest_sha256:"d".repeat(64)}},
  ]) {
    status = {...status, active:changed};
    assert.equal((await resolveStartupBuild(42)).startupCode, "CLIENT_BUILD_MISMATCH");
  }
  status = {...status, active};
  assert.deepEqual((await resolveStartupBuild(42)).value.active, active);
});

test("cached Build inventory refuses an oversized manifest before hashing it", async () => {
  const cache = {match:async () => new Response(new Uint8Array(8_000_001))};
  await assert.rejects(staticInventory(cache, "a".repeat(64), "https://client.test/"),
    {reason:"size_mismatch"});
});

test("startup progress displays received bytes separately from verified files", () => {
  const count = {}, byteCount = {};
  const ui = createStartupProgress({message:{},count,byteCount});
  const signal = new AbortController().signal;
  ui.update(signal,"辞書",3,10,{received:20,total:100});
  assert.equal(count.textContent,"3 / 10");
  assert.equal(byteCount.textContent,"受信済み 20 バイト ／ 対象 100 バイト");
  ui.update(signal,"起動確認",0,undefined);
  assert.equal(count.hidden,true);
  assert.equal(byteCount.hidden,true);
});

test("startup recovery displays the failed step and resets the retry label", (t) => {
  const globals = ["document", "window", "navigator"];
  const descriptors = globals.map(name => Object.getOwnPropertyDescriptor(globalThis,name));
  t.after(() => globals.forEach((name,index) => descriptors[index]
    ? Object.defineProperty(globalThis,name,descriptors[index]) : delete globalThis[name]));
  const loading = {};
  Object.defineProperty(globalThis,"document",{configurable:true,value:{querySelector:() => loading}});
  Object.defineProperty(globalThis,"window",{configurable:true,value:{isSecureContext:true}});
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{storage:{getDirectory(){}}}});
  const details = {};
  const ui = {signal:{aborted:false},startupPhase:"previous step",retry:{},redownload:{},
    recoveryDescription:{},message:{},startupErrorContext:{querySelector:() => details}};
  showStartupRecovery({setup:true,publication:{stored:1,total:2}},ui);
  assert.equal(ui.retry.textContent,"初回準備を再試行");
  showStartupRecovery({kind:"deferred",logContext:{stage:"sync_active_dictionary_pointer",
    path:"./assets/dict/active.json",diagnostic:"readback_failed"}},ui);
  assert.equal(ui.retry.textContent,"起動を再試行");
  assert.equal(ui.startupErrorContext.hidden,false);
  assert.equal(details.textContent,
    "処理：sync_active_dictionary_pointer\n対象：./assets/dict/active.json\n原因コード：readback_failed");
  showStartupRecovery({kind:"deferred",previousActive:true},ui);
  assert.equal(ui.startupErrorContext.hidden,false);
  assert.match(details.textContent,/検証済みデータで利用できる機能は継続/);
  showStartupRecovery({kind:"deferred"},ui);
  assert.equal(ui.startupErrorContext.hidden,true);
});

test("diagnostics preserve the verified active version and ignore candidate page identity", () => {
  const document = {querySelector: () => ({content:"42"})};
  const activeClientIdentity = {buildId:17, clientVersion:"release-β+001"};
  const recorded = createErrorEvent("CLIENT_BUILD_UPDATE_FAILED", {document, activeClientIdentity});
  assert.equal(recorded.client_build_id, 17);
  assert.equal(recorded.client_version, "release-β+001");
  assert.equal(createErrorEvent("CLIENT_BUILD_UPDATE_FAILED", {document}).client_version, "");
});

test("PWA error log sharing starts only from a second tap and keeps a download fallback", async t => {
  if (!globalThis.File) {
    Object.defineProperty(globalThis, "File", {configurable:true, value:NodeFile});
    t.after(() => delete globalThis.File);
  }
  const result = {};
  const actions = new Map();
  const control = label => ({
    hidden:true,
    addEventListener(_event, handle) { actions.set(label, handle); },
    removeAttribute() { delete this.href; },
  });
  const download = control("download"), save = control("save"), shareButton = control("share");
  download.parentElement = {querySelector:selector => ({
    "[data-error-log-result]":result, "[data-error-log-save]":save,
    "[data-error-log-share]":shareButton,
  })[selector]};
  const revoked = [];
  let calls = 0;
  let shared;
  const blob = new Blob(["diagnostic\n"]);
  let prepareSnapshot = async () => ({blob});
  const page = control("page");
  installErrorLogExport(download, {
    snapshot:() => prepareSnapshot(),
    onError:exception => assert.fail(exception),
    share:{
      canShare:() => true,
      share(payload) {
        calls++;
        shared = payload.files[0];
        throw new DOMException("dismissed", "AbortError");
      },
    },
    urls:{createObjectURL:() => "blob:test", revokeObjectURL:url => revoked.push(url)},
    page,
  });
  await actions.get("download")();
  assert.equal(calls, 0);
  assert.equal(save.href, "blob:test");
  assert.equal(save.download, "error.log");
  assert.equal(shareButton.hidden, false);
  assert.deepEqual(revoked, []);
  const sharing = actions.get("share")();
  assert.equal(calls, 1);
  await sharing;
  assert.equal(shared.name, "error.log");
  assert.equal(await shared.text(), "diagnostic\n");
  assert.equal(save.hidden, false);
  actions.get("page")();
  assert.deepEqual(revoked, ["blob:test"]);
  assert.equal(save.hidden, true);

  let finishPreparation;
  prepareSnapshot = () => new Promise(resolve => { finishPreparation = resolve; });
  const preparing = actions.get("download")();
  actions.get("page")();
  finishPreparation({blob});
  await preparing;
  assert.equal(save.hidden, true);
  assert.equal(save.href, undefined);
  assert.equal(result.textContent, "");
  assert.equal(download.disabled, false);
});

test("redownload returns the HTTP and verification facts for mismatched Build IDs", async t => {
  const manifest = JSON.stringify({schema_version:2, client_build_id:2, files:[
    {path:"./index.html", required_for:"client", size_bytes:1, sha256:"a".repeat(64)},
  ]});
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.headers["X-ReORSG-Redownload"], "1");
    return new Response(manifest, {status:200});
  });
  const outcome = await readDistributionManifest({activeName:null, reuseActive:false,
    manifestPath:"static_manifest.json", networkOnly:true, limit:4096, clientBuildId:"1"});
  assert.equal(outcome.diagnostic, "client_build_id_mismatch");
  assert.deepEqual(outcome.logContext, {
    source:"network", has_active:false, redownload:true, ready:"client", stage:"compare_build_ids",
    actual_size:Buffer.byteLength(manifest), actual_sha256:outcome.logContext.actual_sha256,
    http_status:200, expected_build_id:1, actual_build_id:2,
  });
  assert.match(outcome.logContext.actual_sha256, /^[a-f0-9]{64}$/);
});

test("a fixed Build is read from its verified Active cache and projects only managed assets", async t => {
  const clientVersion = "fixed-β";
  const buildId = createHash("sha256").update(clientVersion).digest().readUIntBE(0, 6);
  const entries = [
    ["LICENSE", "license"], ["assets/data/character/character_master.csv", "character_csv"],
    ["assets/fallback_assets/character.png", "fallback_asset"],
    ["assets/scene/loading_assets.json", "scene_json"],
    ["assets/scene/scene_downloading.json", "scene_json"],
    ["assets/scene/scene_index.json", "scene_index"], ["assets/scene/title.json", "scene_json"],
    ["bootstrap/bootstrap.js", "javascript"], ["bootstrap/index.html", "html"],
    ["build-state.js", "javascript"],
    ["data/bootstrap-install.js", "javascript"],
    ["data/bootstrap-quest-recovery.js", "javascript"],
    ["index.html", "html"], ["manifest.webmanifest", "web_app_manifest"],
    ["pkg/reorsg_client.js", "javascript"], ["pkg/reorsg_client_bg.wasm", "wasm"], ["sw.js", "service_worker"],
  ].map(([path, kind]) => ({path:`./${path}`, kind, size_bytes:1, sha256:"a".repeat(64)}));
  const commit = "b".repeat(40);
  const raw = JSON.stringify({schema_version:3, client_version:clientVersion, client_build_id:buildId,
    game_assets_commit_sha:commit, supported_dictionary_schema_versions:[1], files:entries});
  const hash = createHash("sha256").update(raw).digest("hex");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let cachedManifest = raw;
  let cachedHash = hash;
  t.after(() => previous ? Object.defineProperty(globalThis, "caches", previous) : delete globalThis.caches);
  t.after(() => navigatorBefore ? Object.defineProperty(globalThis, "navigator", navigatorBefore) : delete globalThis.navigator);
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{storage:{
    getDirectory:async () => ({getDirectoryHandle:async () => { throw new DOMException("Missing", "NotFoundError"); }}),
  }}});
  Object.defineProperty(globalThis, "caches", {configurable:true, value:{
    open:async () => ({match:async () => new Response(cachedManifest, {headers:{"X-ReORSG-Manifest-SHA256":cachedHash}})}),
  }});
  const options = {activeName:"candidate", reuseActive:true,
    manifestPath:"static_manifest.json", limit:4096, clientBuildId:String(buildId)};
  const verified = await readDistributionManifest({...options, activeBuild:{id:buildId, manifestHash:hash}});
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const retired = JSON.stringify({...JSON.parse(raw), files:entries.filter(entry => entry.path !== "./assets/scene/loading_assets.json")});
  const retiredHash = createHash("sha256").update(retired).digest("hex");
  const retiredInventory = await staticInventory({match:async () => new Response(retired)}, retiredHash, "https://client.test/", {recorded:true});
  assert.equal(retiredInventory.buildId, buildId);
  assert.equal(retiredInventory.files.has("assets/scene/loading_assets.json"), false);
  await assert.rejects(staticInventory({match:async () => new Response(retired)}, retiredHash, "https://client.test/"),
    {diagnostic:"missing_required_static_manifest_entry"});
  assert.equal(JSON.parse(core.asset_policy("distributedBuildManifest", JSON.stringify([retired]))).ok, false);
  const transportPolicy = document => JSON.parse(core.asset_policy("distributedBuildTransportManifest", JSON.stringify([JSON.stringify(document)])));
  const newKind = {...JSON.parse(raw), files:entries.map(entry => entry.kind === "character_csv"
    ? {...entry, kind:"future_character_data"} : entry)};
  assert.equal(transportPolicy(newKind).ok, true);
  assert.equal(JSON.parse(core.asset_policy("distributedBuildManifest", JSON.stringify([JSON.stringify(newKind)]))).ok, false);
  assert.equal(transportPolicy({...newKind, files:newKind.files.map(entry => entry.kind === "future_character_data"
    ? {...entry, path:"./assets/../settings/unsafe.json"} : entry)}).ok, false);
  const packagedFiles = newKind.files.map(entry => {
    let group = "repository";
    if (entry.kind === "future_character_data") group = "future";
    if (entry.kind.startsWith("scene_")) group = "scene";
    return {...entry, package:entry.path.startsWith("./assets/") ? `packages/${group}_0001.zip` : ""};
  });
  const packages = [...new Set(packagedFiles.map(entry => entry.package).filter(Boolean))].sort().map(path => ({
    path, compression:"zip", size_bytes:1, sha256:"a".repeat(64),
    uncompressed_size_bytes:packagedFiles.filter(entry => entry.package === path).reduce((size, entry) => size + entry.size_bytes,0),
  }));
  const packaged = {...newKind, schema_version:4, files:packagedFiles, packages};
  assert.equal(transportPolicy(packaged).ok,true);
  assert.equal(JSON.parse(core.asset_policy("distributedBuildManifest", JSON.stringify([JSON.stringify(packaged)]))).ok,false);
  assert.equal(transportPolicy({...packaged, packages:packages.map((entry,index) => index === 0
    ? {...entry, uncompressed_size_bytes:entry.uncompressed_size_bytes + 1} : entry)}).ok,false);
  const rejected = await readDistributionManifest(options);
  assert.equal(rejected.diagnostic, "missing_verified_build_reference");
  const conflicting = await readDistributionManifest({...options, activeBuild:{id:buildId, manifestHash:"c".repeat(64)}});
  assert.equal(conflicting.diagnostic, "active_build_manifest_conflict");
  cachedManifest = JSON.stringify({schema_version:2,client_build_id:buildId,files:[]});
  cachedHash = createHash("sha256").update(cachedManifest).digest("hex");
  const obsolete = await readDistributionManifest({...options, activeBuild:{id:buildId, manifestHash:cachedHash}});
  assert.equal(obsolete.diagnostic, "invalid_static_manifest_identity");
  cachedManifest = raw;
  cachedHash = hash;
  const staged = new Map();
  projectBuildMetadata(verified.value.identity, staged);
  const rawProjection = new TextDecoder().decode(staged.get("game_assets_manifest.json"));
  assert.equal(rawProjection, JSON.stringify({schema_version:1, files:verified.value.identity.files.filter(
    entry => entry.path.startsWith("./assets/") && entry.kind !== "scene_index")}));
  const decode = name => JSON.parse(new TextDecoder().decode(staged.get(name)));
  assert.equal(decode("game_assets_source.json").commit_sha, commit);
  assert.deepEqual(decode("game_assets_manifest.json").files,
    entries.filter(entry => ["character_csv", "fallback_asset", "scene_json"].includes(entry.kind)));
  let responseStatus = 200;
  let fixedBytes = raw;
  let publishedBytes = raw;
  t.mock.method(globalThis, "fetch", async (url, fetchOptions) => {
    if (url === "./static_manifest.json") return new Response(publishedBytes);
    assert.equal(publishedBytes, raw, "an obsolete manifest must not trigger a fixed Build request");
    assert.equal(url, `./builds/${buildId}/static_manifest.json`);
    assert.equal(fetchOptions.headers["X-ReORSG-Update-Manifest"], "1");
    return new Response(fixedBytes, {status:responseStatus});
  });
  publishedBytes = JSON.stringify({schema_version:2, client_build_id:buildId, files:entries});
  assert.equal((await checkPublishedClientBuild(null)).ok, false);
  publishedBytes = raw;
  assert.deepEqual((await checkDistributionRevision({id:buildId, manifestHash:hash})).value, {changed:false});
  const revision = await checkDistributionRevision({id:buildId - 1, manifestHash:hash});
  assert.equal(revision.code, "CLIENT_BUILD_UPDATE_REQUIRED");
  assert.deepEqual(revision.logContext, {expected_build_id:buildId - 1, actual_build_id:buildId});
  const activeConflict = await checkDistributionRevision({id:buildId, manifestHash:"c".repeat(64)});
  assert.equal(activeConflict.diagnostic,"client_build_manifest_conflict");
  assert.equal(activeConflict.logContext.expected_sha256,"c".repeat(64));
  assert.equal(activeConflict.logContext.actual_sha256,hash);
  assert.equal(activeConflict.logContext.actual_build_id,buildId);
  const repaired = await readFixedClientBuild({id:buildId, manifestHash:hash});
  assert.equal(repaired.value.generation.client_version, clientVersion);
  const wrong = await readFixedClientBuild({id:buildId, manifestHash:"c".repeat(64)});
  assert.equal(wrong.diagnostic, "raw_manifest_hash_mismatch");
  assert.equal(wrong.logContext.actual_sha256, hash);
  fixedBytes = raw + "\n";
  const mismatch = await checkPublishedClientBuild(null);
  assert.equal(mismatch.diagnostic,"fixed_build_manifest_conflict");
  const invalidCorrection = await checkDistributionRevision({id:buildId - 1, manifestHash:hash});
  assert.equal(invalidCorrection.diagnostic, "fixed_build_manifest_conflict");
  assert.equal(mismatch.logContext.expected_sha256,hash);
  assert.equal(mismatch.logContext.actual_sha256,createHash("sha256").update(fixedBytes).digest("hex"));
  const logged = createErrorEvent("CLIENT_BUILD_UPDATE_FAILED",{detail:{path:mismatch.path,...mismatch.logContext}});
  assert.equal(logged.context.path,`builds/${buildId}/static_manifest.json`);
  fixedBytes = new Uint8Array([0xff]);
  const malformedHash = createHash("sha256").update(fixedBytes).digest("hex");
  const malformed = await readFixedClientBuild({id:buildId,manifestHash:malformedHash});
  assert.equal(malformed.diagnostic,"invalid_utf8");
  assert.equal(malformed.path,`builds/${buildId}/static_manifest.json`);
  assert.equal(malformed.logContext.actual_sha256,malformedHash);
  fixedBytes = raw;
  responseStatus = 410;
  assert.equal((await readFixedClientBuild({id:buildId, manifestHash:hash})).kind, "missing");
  responseStatus = 503;
  assert.equal((await readFixedClientBuild({id:buildId, manifestHash:hash})).kind, "network");
  const resumed = await readFixedClientBuild({id:buildId, manifestHash:hash}, undefined, "https://client.test/play/");
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.generation.client_version, clientVersion);
  const corrupt = await readFixedClientBuild({id:buildId, manifestHash:"c".repeat(64)}, undefined,
    "https://client.test/play/");
  assert.equal(corrupt.diagnostic, "raw_manifest_hash_mismatch");
});

test("manifest diagnostics include verification facts without copying exception text or URL secrets", () => {
  const exception = new TypeError("token=secret\nC:\\Users\\private\\asset");
  exception.cause = new Error("Authorization: Bearer other-secret");
  exception.stack = "TypeError: token=secret\n    at prepare (https://test.local/data/distribution.js?key=private:27:4)";
  const record = createErrorEvent("GAME_DATA_CORRUPT", {
    component:"static_distribution", operation:"compare_build_ids",
    detail:{diagnostic:"client_build_id_mismatch", path:"static_manifest.json",
      expected_build_id:100, actual_build_id:200, authorization:"hidden"},
    exception, origin:"https://test.local",
    document:{querySelector:() => ({content:"100"})},
  });
  assert.equal(record.error_code, "client_build_id_mismatch");
  assert.equal(record.client_build_id, 100);
  assert.deepEqual(record.context, {path:"static_manifest.json", diagnostic:"client_build_id_mismatch",
    expected_build_id:100, actual_build_id:200, support_code:"GAME_DATA_CORRUPT"});
  assert.equal(record.stack, "data/distribution.js:27:4");
  assert.deepEqual(record.causes.map(cause => cause.type), ["TypeError", "Error"]);
  assert.doesNotMatch(JSON.stringify(record), /secret|private|authorization/i);
  const checkpoint = createErrorEvent("QUEST_CHECKPOINT_RECOVERY_REQUIRED", {
    detail:{path:"./.cache/quest.json",candidate_path:"./.cache/quest.previous.json"},
  });
  assert.equal(checkpoint.context.path, ".cache/quest.json");
  assert.equal(checkpoint.context.candidate_path, ".cache/quest.previous.json");
  const localPath = createErrorEvent("QUEST_CHECKPOINT_RECOVERY_REQUIRED", {
    detail:{path:"./.cache/private.json"},
  });
  assert.equal(localPath.context.path, undefined);
});

test("dictionary repair logs distinguish the unavailable generation and the replacement candidate", () => {
  const detail = {
    path:"dictionaries/7/asset_dictionary_manifest.json", diagnostic:"fixed_dictionary_unavailable",
    candidate_path:"dictionaries/8/css/assets_dict.json", candidate_diagnostic:"hash_mismatch",
    http_status:404, expected_dictionary_version:7, actual_dictionary_version:8,
  };
  const record = createErrorEvent("ASSET_DICTIONARY_REPAIR_FAILED",{detail});
  assert.deepEqual(record.context,{...detail,support_code:"ASSET_DICTIONARY_REPAIR_FAILED"});
  const unsafe = createErrorEvent("ASSET_DICTIONARY_REPAIR_FAILED",{
    detail:{...detail,candidate_path:"dictionaries/8/css/assets_dict.json?token=secret"},
  });
  assert.equal(unsafe.context.candidate_path,undefined);
});

test("Quest voice failures record a numbered logical reference without arbitrary audio identifiers", () => {
  const detail = {quest_id:7, diagnostic:"voice_asset_missing", voice_reference:"voice/vo_char_1001_021_hca.hca"};
  const event = createErrorEvent("QUEST_VOICE_FAILED", {component:"quest", operation:"prepare_voice", detail});
  assert.deepEqual(event.context, {...detail, support_code:"QUEST_VOICE_FAILED"});
  const unsafe = createErrorEvent("QUEST_VOICE_FAILED", {
    detail:{...detail, voice_reference:"voice/vo_char_1001_021_hca.hca?token=secret"},
  });
  assert.equal(unsafe.context.voice_reference, undefined);
});

test("the fixed entry is served from verified recovery bytes without the game cache", async () => {
  const bootstrap = await readFile(new URL("../web/bootstrap/index.html", import.meta.url), "utf8");
  const exportControls = bootstrap.match(/<div>\s*<button[^>]*data-error-log-download[^]*?<\/div>/)?.[0];
  assert.ok(exportControls);
  for (const control of ["share", "save", "result", "status"])
    assert.match(exportControls, new RegExp(`data-error-log-${control}(?:\\s|>)`));
  const root = "https://client.test/";
  const files = new Map([
    ["bootstrap/index.html", '<title>Recovery</title><link rel="stylesheet" href="./bootstrap.css">'],
    ["bootstrap/bootstrap.js", "void 0;"],
    ["bootstrap/bootstrap.css", "#boot-progress-stage { display: grid; }"],
    ["manifest.webmanifest", "{}"],
    ["data/bootstrap-install.js", "export const value = 1;"],
    ...["error-log", "error-log-event", "error-log-export", "error-log-storage", "asset-import-ui"].map(name =>
      [`shared/${name}.js`, `// ${name} fixture`]),
  ]);
  const version = "bootstrap-shell-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const manifest = JSON.stringify({schema_version:3, client_version:version, client_build_id:id,
    files:[...files].map(([path, bytes]) => ({
      path:`./${path}`, size_bytes:Buffer.byteLength(bytes), sha256:createHash("sha256").update(bytes).digest("hex"),
    }))});
  const stores = new Map();
  let cacheWritesAllowed = true;
  let rejectedWrites = 0;
  const cache = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const stored = stores.get(name);
    return {match:async url => stored.get(String(url))?.clone(), put:async (url, response) => {
      if (!cacheWritesAllowed) {
        rejectedWrites++;
        throw Object.assign(new Error("Cache is full"), {name:"QuotaExceededError"});
      }
      stored.set(String(url), response);
    }};
  };
  let online = true;
  let networkManifest = manifest;
  const requestedPaths = [];
  let active = null;
  let initialState = {};
  const context = createContext({
    URL, Response, TextDecoder, TextEncoder, crypto:globalThis.crypto,
    self:{location:new URL("sw.js", root), registration:{scope:root}, addEventListener(){},
      reorsgClientBuildState:async change => {
        const current = {...initialState, active, pending:null};
        initialState = change?.(current) ?? current;
        return initialState;
      },
      navigator:{locks:{request:(_key, work) => work()}}},
    caches:{has:async name => stores.has(name), open:async name => cache(name)},
    fetch:async url => {
      assert.equal(online, true);
      const path = new URL(url).pathname;
      requestedPaths.push(path);
      const body = path.endsWith("/static_manifest.json") ? networkManifest : files.get(path.replace(`/builds/${id}/`, ""));
      assert.notEqual(body, undefined);
      return new Response(body);
    },
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  await runInContext("rememberBootstrap()", context);
  const install = await runInContext('prepareBootstrapInstall("owner")', context);
  assert.equal(install.id, id);
  const incomplete = JSON.parse(manifest);
  incomplete.files = incomplete.files.filter(entry => entry.path !== "./bootstrap/bootstrap.css");
  networkManifest = JSON.stringify(incomplete);
  requestedPaths.length = 0;
  await assert.rejects(runInContext('caches.open("reorsg-bootstrap").then(downloadBootstrap)', context),
    {path:"./bootstrap/bootstrap.css"});
  assert.deepEqual(requestedPaths, ["/static_manifest.json", `/builds/${id}/static_manifest.json`]);
  assert.equal(await (await cache("reorsg-bootstrap").match(root + "static_manifest.json")).text(), manifest);
  const oldHtml = files.get("bootstrap/index.html");
  const nextHtml = "<title>Replacement recovery</title>";
  files.set("bootstrap/index.html", nextHtml);
  networkManifest = JSON.stringify({...JSON.parse(manifest), files:JSON.parse(manifest).files.map(entry =>
    entry.path === "./bootstrap/index.html" ? {...entry, size_bytes:Buffer.byteLength(nextHtml),
      sha256:createHash("sha256").update(nextHtml).digest("hex")} : entry)});
  const recoveryCache = cache("reorsg-bootstrap");
  const recoveryKeys = [...stores.get("reorsg-bootstrap").keys()];
  context.interruptedRecoveryCache = {...recoveryCache, async delete(url) {
    return stores.get("reorsg-bootstrap").delete(url);
  }, async put(url, value) {
    if (url.endsWith("/bootstrap.js")) throw new DOMException("Cache full", "QuotaExceededError");
    return recoveryCache.put(url, value);
  }};
  await assert.rejects(runInContext("downloadBootstrap(interruptedRecoveryCache)", context), {name:"QuotaExceededError"});
  assert.deepEqual([...stores.get("reorsg-bootstrap").keys()], recoveryKeys);
  assert.equal(await (await runInContext('readBootstrapFile("index.html")', context)).text(), oldHtml);
  files.set("bootstrap/index.html", oldHtml);
  networkManifest = manifest;
  const installerUrl = `${root}__bootstrap_install/${install.hash}/data/bootstrap-install.js`;
  context.installerRequest = {url:installerUrl, headers:new Map()};
  const unowned = await runInContext('fetchDistributionFile(installerRequest, {clientId:"other"})', context);
  assert.equal(unowned.type, "error");
  const expectedInstaller = files.get("data/bootstrap-install.js");
  files.set("data/bootstrap-install.js", expectedInstaller.replace("1", "2"));
  const mismatched = await runInContext('fetchDistributionFile(installerRequest, {clientId:"owner"})', context);
  assert.equal(mismatched.type, "error");
  files.set("data/bootstrap-install.js", expectedInstaller);
  const installed = await runInContext('fetchDistributionFile(installerRequest, {clientId:"owner"})', context);
  assert.equal(await installed.text(), expectedInstaller);
  stores.delete("reorsg-build-candidate-" + install.hash);
  online = false;
  const offlineLog = await runInContext('readBootstrapFile("shared/error-log.js")', context);
  assert.equal(await offlineLog.text(), files.get("shared/error-log.js"));
  const styleRequest = 'fetchDistributionFile({url:new URL("bootstrap.css", self.registration.scope).href, headers:new Map()}, {})';
  const recoveryHash = createHash("sha256").update(files.get("bootstrap/bootstrap.css")).digest("hex");
  const recoveryHtml = files.get("bootstrap/index.html").replace("bootstrap.css",
    `bootstrap.css?bootstrap_sha256=${recoveryHash}`);
  const offlineStyle = await runInContext(styleRequest, context);
  assert.equal(await offlineStyle.text(), files.get("bootstrap/bootstrap.css"));
  context.oversizedBootstrapResponse = {clone:() => ({blob:async () => ({
    size:8_000_001, arrayBuffer:() => assert.fail("Oversized Bootstrap bytes must not be materialized"),
  })})};
  assert.equal(await runInContext(
    "verifiedCachedBootResponse(oversizedBootstrapResponse, {size_bytes:10})", context), null);
  await cache("reorsg-bootstrap").put(`${root}__bootstrap_cache/${install.hash}/bootstrap.css`,
    new Response("corrupted stylesheet"));
  assert.equal((await runInContext(styleRequest, context)).type, "error");
  const response = await runInContext(
    'fetchDistributionFile({url:self.registration.scope, mode:"navigate", headers:new Map()}, {})', context);
  assert.equal(await response.text(), recoveryHtml);
  assert.equal(stores.size, 1);
  online = true;
  assert.equal(await (await runInContext(styleRequest, context)).text(), files.get("bootstrap/bootstrap.css"));
  assert.equal(requestedPaths.at(-1), `/builds/${id}/bootstrap/bootstrap.css`);
  await runInContext("rememberBootstrap()", context);
  online = false;
  assert.equal(await (await runInContext(styleRequest, context)).text(), files.get("bootstrap/bootstrap.css"));
  const activeFiles = new Map(files);
  activeFiles.set("bootstrap/index.html", '<title>Confirmed Build</title><link rel="stylesheet" href="./bootstrap.css">');
  activeFiles.set("bootstrap/bootstrap.css", "body { color: green; }");
  activeFiles.set("extra.mjs", "export const restored = true;");
  const styleHash = createHash("sha256").update(activeFiles.get("bootstrap/bootstrap.css")).digest("hex");
  const activeHtml = activeFiles.get("bootstrap/index.html").replace("bootstrap.css",
    `bootstrap.css?bootstrap_sha256=${styleHash}`);
  const activeManifest = JSON.stringify({schema_version:3, client_build_id:124,
    files:[...activeFiles].map(([path, body]) => ({
      path:"./" + path, size_bytes:Buffer.byteLength(body), sha256:createHash("sha256").update(body).digest("hex"),
    }))});
  const activeHash = createHash("sha256").update(activeManifest).digest("hex");
  active = {id:124, manifestHash:activeHash, cacheName:"reorsg-build-candidate-" + activeHash};
  const activeCache = cache(active.cacheName);
  await activeCache.put(root + "static_manifest.json", new Response(activeManifest));
  for (const [path, body] of activeFiles) await activeCache.put(root + path, new Response(body));
  const rootRequest = 'fetchDistributionFile({url:self.registration.scope, mode:"navigate", headers:new Map()}, {})';
  const activeStyleRequest = styleRequest.replace("bootstrap.css", `bootstrap.css?bootstrap_sha256=${styleHash}`);
  const recoveryStyleRequest = styleRequest.replace("bootstrap.css", `bootstrap.css?bootstrap_sha256=${recoveryHash}`);
  cacheWritesAllowed = false;
  assert.equal(await (await runInContext(rootRequest, context)).text(), activeHtml);
  const pinnedStyle = await runInContext(activeStyleRequest, context);
  assert.equal(pinnedStyle.headers.get("Content-Type"), "text/css");
  assert.equal(await pinnedStyle.text(), activeFiles.get("bootstrap/bootstrap.css"));
  cacheWritesAllowed = true;
  await activeCache.put(root + "bootstrap/bootstrap.css", new Response("corrupted active stylesheet"));
  cacheWritesAllowed = false;
  assert.equal(await (await runInContext(rootRequest, context)).text(), recoveryHtml);
  assert.equal(await (await runInContext(recoveryStyleRequest, context)).text(), files.get("bootstrap/bootstrap.css"));
  assert.equal((await runInContext(activeStyleRequest, context)).type, "error");
  assert.equal(rejectedWrites, 0);
  cacheWritesAllowed = true;
  await activeCache.put(root + "bootstrap/bootstrap.css", new Response(activeFiles.get("bootstrap/bootstrap.css")));
  assert.equal(await (await runInContext(rootRequest, context)).text(), activeHtml);
  const savedFiles = new Map(activeFiles);
  savedFiles.set("static_manifest.json", activeManifest);
  const opfs = (parts = []) => ({
    getDirectoryHandle:async name => {
      if (parts.length === 2 && name === "125") throw new DOMException("No fixed build", "NotFoundError");
      return opfs([...parts, name]);
    },
    getFileHandle:async name => ({getFile:async () => {
      assert.deepEqual(parts.slice(0, 3), ["game","versions","124"]);
      const content = savedFiles.get([...parts.slice(3), name].join("/"));
      assert.notEqual(content, undefined);
      return new Blob([content]);
    }}),
  });
  context.self.navigator.storage = {getDirectory:async () => opfs()};
  const cachedActiveFiles = stores.get(active.cacheName);
  stores.delete(active.cacheName);
  assert.equal(await (await runInContext(rootRequest, context)).text(), activeHtml);
  cacheWritesAllowed = false;
  const fixedRequest = path => runInContext(`{
    fetchDistributionFile({url:new URL("builds/124/${path}", self.registration.scope).href,
      headers:new Map()}, {request:{}})
  }`, context);
  context.indexedDB = {};
  const module = await fixedRequest("extra.mjs");
  assert.equal(module.headers.get("Content-Type"), "text/javascript");
  assert.equal(await module.text(), activeFiles.get("extra.mjs"));
  assert.equal(await (await fixedRequest("static_manifest.json")).text(), activeManifest);
  assert.equal(rejectedWrites, 0);
  cacheWritesAllowed = true;
  savedFiles.set("bootstrap/bootstrap.css", "damaged stored stylesheet");
  assert.equal(await (await runInContext(rootRequest, context)).text(), recoveryHtml);
  delete context.self.navigator.storage;
  stores.set(active.cacheName, cachedActiveFiles);
  await activeCache.put(root + "shared/error-log.js", new Response("damaged module"));
  assert.equal(await (await runInContext(rootRequest, context)).text(), recoveryHtml);
  stores.get("reorsg-bootstrap").set(`${root}__bootstrap_cache/${install.hash}/index.html`, new Response("wrong content"));
  assert.equal(await runInContext('readBootstrapFile("index.html")', context), null);
  const oldManifest = JSON.stringify({schema_version:2, client_build_id:125, files:[{path:"./index.html"}]});
  const oldHash = createHash("sha256").update(oldManifest).digest("hex");
  active = {id:125, manifestHash:oldHash, cacheName:"reorsg-static-" + oldHash};
  const oldCache = cache(active.cacheName);
  await oldCache.put(root + "static_manifest.json", new Response(oldManifest));
  await oldCache.put(root + "index.html", new Response(oldHtml));
  assert.equal((await runInContext("readBootstrapState()", context)).reason, "storage_unavailable");
  context.self.navigator.storage = {getDirectory:async () => opfs()};
  const legacyState = await runInContext("readBootstrapState()", context);
  assert.equal(legacyState.ready, false);
  assert.equal(legacyState.hasActive, true);
  assert.equal(legacyState.reason, "legacy_build_requires_recovery");
  assert.equal(await (await oldCache.match(root + "static_manifest.json")).text(), oldManifest);
});

test("a dictionary-only commit preserves the active Build and rejects stale revisions", async () => {
  const hash = "a".repeat(64);
  const previous = {generation_id:1, dictionary_version:1, manifest_sha256:"b".repeat(64)};
  const next = {generation_id:2, dictionary_version:2, manifest_sha256:"c".repeat(64)};
  let state = {
    active:{id:7, manifestHash:hash, dictionary:previous, cacheName:"build-cache", active_revision:5},
    preparing:{owner:"owner", peers:[], mode:"dictionary"},
    dictionaryJournal:{id:19, owner:"owner", plan:{next}},
  };
  const context = createContext({
    self:{addEventListener(){}, reorsgClientBuildState:async change => (state = change(state) ?? state)},
    event:{source:{id:"owner"}, data:{type:"dictionary-update-commit", expectedRevision:hash,
      baseRevision:4, baseDictionary:1, dictionary:next, operation:19, deadline:Date.now()+30_000}},
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  const commit = () => runInContext("handleBuildMessage(event)", context);
  assert.equal((await commit()).ok, false);
  assert.equal(state.active.dictionary, previous);
  assert.equal(state.dictionaryJournal.id, 19);
  context.event.data.baseRevision = 5;
  assert.equal((await commit()).ok, true);
  assert.equal(state.active.id, 7);
  assert.equal(state.active.manifestHash, hash);
  assert.equal(state.active.cacheName, "build-cache");
  assert.equal(state.active.dictionary, next);
  assert.equal(state.active.active_revision, 6);
  assert.equal(state.dictionaryJournal, null);
});

test("starting a Build trial requires the Active revision that was verified", async () => {
  const code = (await readFile(new URL("../web/sw.js", import.meta.url),"utf8"))
    .replace("const CLIENT_BUILD_ID = 0;", "const CLIENT_BUILD_ID = 8;");
  const root = "https://client.test/";
  const sha256 = text => createHash("sha256").update(text).digest("hex");
  const supervisorPath = "data/isolated-title-trial.js";
  const supervisor = "export {};";
  const previousManifest = JSON.stringify({schema_version:3,client_build_id:7,files:[
    {path:"./"+supervisorPath,size_bytes:supervisor.length,sha256:sha256(supervisor)},
  ]});
  let workerSource = "const BUILD_PROTOCOL = 1;\nconst BOOTSTRAP_PROTOCOL = 1;";
  const shell = [["./index.html","html"], ["./build-state.js","javascript"],
    ["./data/bootstrap-quest-recovery.js","javascript"],
    ["./pkg/reorsg_client.js","javascript"], ["./pkg/reorsg_client_bg.wasm","wasm"]]
    .map(([path,kind]) => ({path,kind,size_bytes:supervisor.length,sha256:sha256(supervisor)}));
  const makeCandidateManifest = files => JSON.stringify({
    schema_version:3,client_build_id:8,supported_dictionary_schema_versions:[1],files,
  });
  let candidateManifest = makeCandidateManifest(shell.slice(0, -1));
  const old = {id:7,manifestHash:sha256(previousManifest),cacheName:"previous",active_revision:5,
    dictionary:{dictionary_version:2,manifest_sha256:"b".repeat(64)}};
  const hash = sha256(candidateManifest);
  const candidate = {id:8,manifestHash:hash,cacheName:"reorsg-build-candidate-"+hash,
    dictionary:{dictionary_version:4,dictionary_schema_version:1,manifest_sha256:"c".repeat(64)}};
  let state = {active:old,preparing:{owner:"owner",peers:[]}};
  let advanceBeforeCommit = false;
  let cacheReads = 0;
  const context = createContext({
    URL,Response,TextDecoder,crypto:globalThis.crypto,
    performance:{timeOrigin:0,now:() => 1000},
    self:{location:new URL("sw.js",root),registration:{scope:root},clients:{matchAll:async () => []},
      addEventListener(){},async reorsgClientBuildState(change) {
        if (!change) return state;
        if (advanceBeforeCommit) state = {...state,active:{...state.active,active_revision:6,
          dictionary:{dictionary_version:3,manifest_sha256:"d".repeat(64)}}};
        return (state = change(state) ?? state);
      }},
    caches:{has:async name => name === "previous",open:async name => ({async match(url) {
      cacheReads++;
      if (name === "previous")
        return new Response(url.endsWith("/"+supervisorPath) ? supervisor : previousManifest);
      if (name === candidate.cacheName)
        return new Response(url.endsWith("/static_manifest.json") ? candidateManifest :
          url.endsWith("/sw.js") ? workerSource : supervisor);
    }})},
    event:{source:{id:"owner"},data:{type:"client-build-begin",candidate,expectedRevision:old.manifestHash,
      expectedBuildId:7,expectedActiveRevision:4,dictionaryOperation:null,deadline:Date.now()+30_000}},
  });
  runInContext(code,context);
  const handle = () => runInContext("handleBuildMessage(event)",context);
  assert.equal((await handle()).reason,"active_build_changed");
  assert.equal(cacheReads,0);
  context.event.data.expectedActiveRevision = 5;
  assert.equal((await handle()).reason,"invalid_candidate_cache");
  assert.equal(state.pending,undefined);
  candidateManifest = makeCandidateManifest(shell);
  candidate.manifestHash = sha256(candidateManifest);
  candidate.cacheName = "reorsg-build-candidate-" + candidate.manifestHash;
  advanceBeforeCommit = true;
  assert.equal((await handle()).reason,"active_build_changed");
  assert.equal(state.active.active_revision,6);
  assert.equal(state.pending,undefined);
  context.event.data.expectedActiveRevision = 6;
  advanceBeforeCommit = false;
  assert.equal((await handle()).ok,true);
  assert.equal(state.pending.baseActiveRevision,6);
  assert.equal(state.pending.previous.dictionary.dictionary_version,3);
  // A prepared candidate may use the existing compatible worker without a new network registration.
  const bindWorker = () => {
    candidateManifest = JSON.stringify({...JSON.parse(makeCandidateManifest(shell)),client_build_id:9,
      files:[...shell,{path:"./sw.js",kind:"service_worker",size_bytes:workerSource.length,sha256:sha256(workerSource)}]});
    candidate.id = 9;
    candidate.manifestHash = sha256(candidateManifest);
    candidate.cacheName = "reorsg-build-candidate-" + candidate.manifestHash;
  };
  state = {active:old,preparing:{owner:"owner",peers:[]}};
  context.event.data.expectedActiveRevision = 5;
  bindWorker();
  assert.equal((await handle()).reason,"worker_build_mismatch");
  workerSource = "const BUILD_PROTOCOL = 2;\nconst BOOTSTRAP_PROTOCOL = 1;";
  bindWorker();
  state.preparedBuild = {id:9,manifestHash:candidate.manifestHash,baseId:7,baseHash:old.manifestHash};
  assert.equal((await handle()).reason,"worker_protocol_incompatible");
  workerSource = "const BUILD_PROTOCOL = 1;\nconst BOOTSTRAP_PROTOCOL = 1;";
  bindWorker();
  state.preparedBuild = {id:9,manifestHash:candidate.manifestHash,baseId:7,baseHash:old.manifestHash};
  assert.equal((await handle()).ok,true);
  assert.equal(state.pending.candidate.id,9);
  assert.equal(state.pending.previous.id,7);
});

test("Build trials commit the Build and dictionary together only on a matching startup confirmation", async () => {
  const old = {id:7, manifestHash:"a".repeat(64), cacheName:"reorsg-build-candidate-"+"a".repeat(64), dictionary:{generation_id:2}, active_revision:5};
  const candidate = {id:8, manifestHash:"b".repeat(64), cacheName:"reorsg-build-candidate-"+"b".repeat(64), dictionary:{generation_id:3, manifest_sha256:"c".repeat(64)}};
  const pending = {id:"trial", bootClient:"candidate", owner:"old", candidate, previous:old,
    previousRevision:old.manifestHash, baseActiveRevision:5, expiresAt:30_000};
  const journal = {id:9, plan:{next:candidate.dictionary}};
  let state = {active:old, pending, dictionaryJournal:journal};
  const notifications = [];
  const warnings = [];
  let now = 1000;
  let liveClients = [{id:"candidate"}, {id:"old-worker"}];
  const context = createContext({
    URL,
    performance:{timeOrigin:0, now:() => now},
    console:{warn:code => warnings.push(code)},
    self:{addEventListener(){}, registration:{scope:"https://client.test/"}, reorsgClientBuildState:async change => (state = change?.(state) ?? state),
      clients:{async matchAll() { return liveClients; }, async get(id) {
        return {postMessage(message) {
          if (id === "closed") throw new Error("The tab closed while notifying it");
          notifications.push([id,message.type]);
        }};
      }}},
    event:{source:{id:"candidate"}, data:{type:"client-build-confirm", trialId:pending.id, buildId:candidate.id,
      baseRevision:old.manifestHash, manifestHash:candidate.manifestHash,
      dictionaryGeneration:3, dictionaryHash:"d".repeat(64)}},
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  const handle = () => runInContext("handleBuildMessage(event)", context);
  assert.equal((await handle()).ok, false);
  assert.equal(state.active, old);
  now = pending.expiresAt;
  context.event.data.dictionaryHash = candidate.dictionary.manifest_sha256;
  assert.equal((await handle()).reason, "candidate_startup_timeout");
  assert.equal(state.active, old);
  assert.equal(state.pending, null);
  assert.equal(state.interrupted.diagnostic, "candidate_startup_timeout");
  now = 1000;
  state = {active:old, pending, dictionaryJournal:journal};
  context.event.data.type = "client-build-rollback";
  context.event.data.path = "./assets/scene/title.json";
  context.event.data.diagnostic = "missing_cached_file";
  assert.equal((await handle()).ok, true);
  assert.equal(state.active, old);
  assert.equal(state.dictionaryJournal, journal);
  assert.equal(state.interrupted.trialId, pending.id);
  assert.equal(state.interrupted.path, "assets/scene/title.json");
  assert.equal(state.interrupted.diagnostic, "missing_cached_file");
  assert.equal(state.sceneCleanup, undefined);
  state = {active:old, committed:{[old.id]:old.manifestHash}, pending, dictionaryJournal:journal,preparing:{owner:"old",peers:["closed","open"]}};
  context.event.data.type = "client-build-confirm";
  context.event.data.dictionaryHash = candidate.dictionary.manifest_sha256;
  assert.equal((await handle()).ok, true);
  assert.equal(state.active.id, candidate.id);
  assert.equal(state.active.dictionary, candidate.dictionary);
  assert.equal(state.active.active_revision, 6);
  assert.ok(state.sceneCleanup[old.manifestHash].references.includes("old-worker"));
  context.cleanupRevision = old.manifestHash;
  assert.equal((await runInContext("retiredSceneCleanupReady({revision:cleanupRevision})",context)).ok,false);
  liveClients = [{id:"new",url:"https://client.test/builds/8/index.html"}];
  assert.equal((await runInContext("retiredSceneCleanupReady({revision:cleanupRevision})",context)).ok,true);
  state.retired = {...state.retired, historical:"reorsg-static-" + old.manifestHash};
  liveClients.push({id:"historical"});
  assert.equal((await runInContext("retiredSceneCleanupReady({revision:cleanupRevision})",context)).ok,false);
  liveClients.pop();
  assert.equal(state.dictionaryJournal, null);
  assert.deepEqual(notifications,[["open","client-build-reload"]]);
  assert.deepEqual(warnings,["CLIENT_BUILD_PEER_NOTIFICATION_FAILED"]);
  assert.equal((await handle()).ok, false);
  context.event.data.type = "client-build-rollback";
  assert.equal((await handle()).ok, false);
  assert.equal(state.active.id, candidate.id);
  assert.equal(state.active.active_revision, 6);
});

test("candidate validation accepts a new Scene transition rejected by the Active parser", async () => {
  const path = "assets/scene/user/unit/list.json";
  const scene = {version:2, scene:"user/unit/list", overlays:[], assets:{bgm:{}, se:{}, background:{}, animation:{},
    ui:{image:{}, button:{back:{px:0, py:0, sx:1, sy:1, rotate:0, transition:{mode:"back"}, state:{
      idle:{file:"./assets/ui/back.png", uv:{u0:0,v0:0,u1:1,v1:1}},
      "on push":{file:"./assets/ui/back.png", uv:{u0:0,v0:0,u1:1,v1:1}},
    }}}, "toggle button":{}, window:{}}}, asset_order:["ui.button.back"], critical:[], prefetch:[]};
  const files = new Map([[path, new Blob([JSON.stringify(scene)])]]);
  const success = JSON.stringify({ok:true});
  const active = {StaticSourcesCore:class {
    insert() { return JSON.stringify({ok:false, dataType:"scene", path, error:"invalid_transition"}); }
    free() {}
  }};
  assert.equal((await validateStaticSources(active, files)).diagnostic, "invalid_transition");
  let catalogRejected = false;
  const candidate = {
    asset_policy(method) {
      return JSON.stringify({ok:true, value:method === "distributedBuildManifest"
        ? {client_build_id:2, files:[]} : {source:"{}", inventory:"{}"}});
    },
    plan_managed_assets() { return JSON.stringify({ok:true, value:{files:[],plan:{firstMismatch:null}}}); },
    StaticSourcesCore:class {
      insert(name, bytes) {
        if (name !== path) return success;
        const validator = new core.StaticSourcesCore();
        try { return validator.insert(name, bytes); }
        finally { validator.free(); }
      }
      finish() { return success; }
      free() {}
    },
    GameAssetsCore:class {
      validate_file_entries() { return catalogRejected ? JSON.stringify({ok:false, dataType:"game_assets", path:"assets/data/master.csv", diagnostic:"invalid_csv"}) : success; }
      revision_feature_status() { return success; }
      free() {}
    },
  };
  const input = {manifestText:"{}", buildId:2, files, includeSaveProbeFiles:true};
  assert.equal((await validateCandidateSources(candidate, input)).ok, true);
  catalogRejected = true;
  assert.equal((await validateCandidateSources(candidate, input)).diagnostic, "invalid_csv");
  files.set(path, new Blob([JSON.stringify({...scene, scene:"wrong"})]));
  assert.equal((await validateCandidateSources(candidate, input)).dataType, "scene");
});

test("candidate staging sends only copied executable bytes and validates in the isolated frame", async t => {
  const runnerPath = "data/client-build/candidate-validation-probe.js";
  const source = await readFile(new URL("../web/" + runnerPath, import.meta.url));
  const script = source.toString().replaceAll("export ", "").replace("await import(moduleUrl)", "mockCandidate");
  const section = new TextEncoder().encode("reorsg.client_build_id");
  const wasm = new Uint8Array([0,97,115,109,1,0,0,0,0,section.length+7,section.length,...section,0,0,0,0,0,2]);
  const moduleBytes = new Uint8Array([4,5,6]);
  const success = JSON.stringify({ok:true});
  let invalid = false;
  const mockCandidate = {
    default:async ({module_or_path}) => assert.deepEqual(new Uint8Array(WebAssembly.Module.customSections(module_or_path,"reorsg.client_build_id")[0]), Uint8Array.of(0,0,0,0,0,2)),
    asset_policy:method => JSON.stringify({ok:true, value:method === "distributedBuildManifest"
      ? {client_build_id:2, files:[]} : {source:"{}", inventory:"{}"}}),
    plan_managed_assets:() => JSON.stringify({ok:true, value:{files:[],plan:{firstMismatch:null}}}),
    StaticSourcesCore:class {
      insert(path) { return invalid && path === "assets/scene/user/unit/list.json"
        ? JSON.stringify({ok:false,dataType:"scene",path,error:"ui.button.back: invalid transition shape"}) : success; }
      finish() { return success; }
      free() {}
    },
    GameAssetsCore:class {
      validate_file_entries() { return success; }
      revision_feature_status() { return success; }
      free() {}
    },
  };
  let receive;
  let removed = 0;
  const frame = {addEventListener(){}, remove(){ removed++; }, contentWindow:{
    postMessage(input, origin, [port, transferredWasm, transferredModule]) {
      assert.equal(origin, "*");
      assert.equal(input.runner, source.toString());
      assert.equal(transferredWasm, input.wasm);
      assert.equal(transferredModule, input.moduleBytes);
      assert.deepEqual(new Uint8Array(transferredModule), moduleBytes);
      const sandbox = createContext({self:{origin:"null"}, URL, Blob, TextEncoder, TextDecoder, WebAssembly, mockCandidate,
        input:structuredClone(input, {transfer:[transferredWasm, transferredModule]})});
      runInContext(script, sandbox);
      void runInContext("probeSavedData(input)", sandbox).then(result => { port.postMessage(result); port.close(); });
    },
  }};
  const globals = {
    window:{addEventListener(_type, handler){ receive = handler; }, removeEventListener(){ receive = undefined; }},
    document:{createElement:() => frame, body:{append(){
      // The response comes from the verified opaque frame rather than the app origin.
      receive({source:frame.contentWindow, origin:"https://client.test", data:{type:"isolated-save-probe-ready"}});
      receive({source:frame.contentWindow, origin:"null", data:{type:"isolated-save-probe-ready"}});
    }}},
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  const candidate = {id:2, manifestHash:"a".repeat(64), bytes:new TextEncoder().encode("{}")};
  const contents = new Map([[runnerPath,new Blob([source])], ["pkg/reorsg_client.js",moduleBytes],
    ["pkg/reorsg_client_bg.wasm",wasm], ["assets/scene/user/unit/list.json",new Blob(["{}"])]]);
  const validate = () => validateIsolatedCandidate(candidate,"https://client.test/",contents,{includeSaveProbeFiles:true});
  assert.equal((await validate()).ok,true);
  assert.equal(contents.has("game_assets_manifest.json"),false);
  assert.equal(wasm.byteLength,section.length+17);
  assert.equal(moduleBytes.byteLength,3);
  invalid = true;
  const failed = await validate();
  assert.equal(failed.kind,"invalid_published_data");
  assert.equal(failed.logContext.validation_build_id,2);
  assert.equal(failed.logContext.candidate_diagnostic,"invalid_transition_shape");
  assert.equal(failed.logContext.reference,"ui.button.back");
  const logged = createErrorEvent("CLIENT_BUILD_UPDATE_FAILED", {detail:{path:failed.path,
    ...failed.logContext, expected_build_id:1, actual_build_id:2, active_manifest_sha256:"b".repeat(64)}});
  assert.equal(logged.context.validation_build_id,2);
  assert.equal(logged.context.active_manifest_sha256,"b".repeat(64));
  assert.equal(logged.context.manifest_sha256,candidate.manifestHash);
  assert.equal(logged.context.reference,"ui.button.back");
  const mismatch = await validateIsolatedCandidate({...candidate,id:3},"https://client.test/",contents,{});
  assert.equal(mismatch.diagnostic,"candidate_validator_identity_mismatch");
  assert.equal(mismatch.logContext.validation_build_id,2);
  assert.equal(mismatch.logContext.stage,"initialize_candidate_wasm");
  assert.equal(removed,3);
});

test("the save probe uses an opaque sandbox and refuses to run on the application origin", async () => {
  const raw = JSON.stringify({schema_version:3, files:[]});
  const hash = createHash("sha256").update(raw).digest("hex");
  const root = "https://client.test/";
  const sw = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const script = (await readFile(new URL("../web/data/client-build/client-build-save-probe.js", import.meta.url), "utf8"))
    .replace("export async function probeSavedData", "async function probeSavedData");
  const context = createContext({
    URL, TextDecoder, Response, crypto:globalThis.crypto,
    self:{location:new URL("sw.js", root), addEventListener(){}},
    caches:{has:async () => true, open:async () => ({match:async () => new Response(raw)})},
    request:{url:`${root}__build_probe/${hash}/frame.html`, mode:"navigate", headers:new Map()},
  });
  runInContext(sw, context);
  const frame = await runInContext("fetchDistributionFile(request, {})", context);
  const csp = frame.headers.get("Content-Security-Policy");
  assert.match(csp, /^sandbox allow-scripts;/);
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /allow-same-origin|connect-src/);
  assert.match(await frame.text(), /self\.origin !== "null"/);
  const probe = {origin:root.slice(0, -1)};
  const inspect = context => runInContext("probeSavedData()", context);
  const appOrigin = createContext({self:probe});
  runInContext(script, appOrigin);
  assert.equal((await inspect(appOrigin)).ok, false);
  probe.origin = "null";
  const ok = JSON.stringify({ok:true});
  const incompatible = JSON.stringify({ok:false});
  const candidate = {
    default:async () => {}, local_deletion:() => ok, quest_storage:() => ok,
    validate_saved_quest_placement:core.validate_saved_quest_placement,
    character_display_selections:text => text === "valid character settings" ? ok : incompatible,
    enemy_display_selections:text => text === "valid enemy settings" ? ok : incompatible,
    GameAssetsCore:class {
      validate_file_entries() { return ok; }
      revision_feature_status() { return ok; }
      home_progress(state) { return JSON.parse(state).validHistory ? ok : incompatible; }
      party() { assert.fail("A saved placement is not a battle party snapshot"); }
      free() {}
    },
  };
  // Substitute only the module loader to keep the read checks under test.
  const placement = {schema_version:core.quest_party_collection_schema_version(),revision:1,
    parties:Array.from({length:8}, (_, index) => ({
      party_id:index + 1, party_name:"", formation_id:1,
      members:[{owned_instance_id:1,character_id:1012,position_no:1}],
    }))};
  const saved = {party:JSON.stringify(placement),state:{validHistory:true},characterDisplay:"valid character settings",
    enemyDisplay:"valid enemy settings"};
  const section = new TextEncoder().encode("reorsg.client_build_id");
  const wasm = new Uint8Array([0,97,115,109,1,0,0,0,0,section.length+7,section.length,...section,0,0,0,0,0,2]);
  const sandbox = createContext({self:probe, mockCandidate:candidate, URL, Blob, saved, WebAssembly, wasm});
  runInContext(script.replace("await import(moduleUrl)", "mockCandidate"), sandbox);
  assert.equal((await runInContext("probeSavedData({saved,files:{},wasm,buildId:2})", sandbox)).ok, true);
  sandbox.obsoleteParty = JSON.stringify({...placement,schema_version:5});
  const rejected = await runInContext("probeSavedData({saved:{...saved,party:obsoleteParty},files:{},wasm,buildId:2})", sandbox);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.diagnostic, "save_probe_quest_placement_invalid");
  assert.equal((await runInContext("probeSavedData({saved:{...saved,state:{validHistory:false}},files:{},wasm,buildId:2})", sandbox)).ok, false);
  assert.equal((await runInContext('probeSavedData({saved:{...saved,enemyDisplay:"invalid"},files:{},wasm,buildId:2})', sandbox)).ok, false);
  assert.equal((await runInContext("probeSavedData({saved,files:{},wasm,buildId:3})", sandbox)).diagnostic, "save_probe_validator_identity_mismatch");
});

test("a title trial serves an opaque canvas and keeps the supervisor on the previous Build", async () => {
  const hash = "a".repeat(64);
  const root = "https://client.test/";
  const state = {pending:{bootClient:"supervisor", candidate:{manifestHash:hash, cacheName:"candidate"},
    previous:{cacheName:"previous"}, expiresAt:30_000}};
  const context = createContext({
    URL, Response, crypto:globalThis.crypto, indexedDB:{},
    performance:{timeOrigin:0, now:() => 1_000},
    self:{location:new URL("sw.js", root), addEventListener(){}, reorsgClientBuildState:async () => state},
    request:{url:`${root}__build_probe/${hash}/title.html`, mode:"navigate", headers:new Map()},
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  assert.equal(await runInContext('cacheForClient({clientId:"supervisor", request:{mode:"same-origin"}})', context), "previous");
  const page = await runInContext("fetchDistributionFile(request, {})", context);
  assert.match(page.headers.get("Content-Security-Policy"), /^sandbox allow-scripts; default-src 'none'/);
  assert.match(await page.text(), /renderTrialTitle/);
  state.pending.expiresAt = 900;
  assert.equal((await runInContext("fetchDistributionFile(request, {})", context)).type, "error");
});

test("fixed game URLs resolve only through the selected Build while the PWA manifest stays at the public root", async () => {
  const scope = "https://client.test/game/";
  const app = "verified application";
  const raw = JSON.stringify({schema_version:3, client_build_id:42, files:[{
    path:"./app.js", kind:"javascript", size_bytes:Buffer.byteLength(app),
    sha256:createHash("sha256").update(app).digest("hex"),
  }]});
  const hash = createHash("sha256").update(raw).digest("hex");
  const cacheName = "reorsg-build-candidate-" + hash;
  const updatedApp = "updated application";
  const updatedWasm = new Uint8Array([0,97,115,109,1,0,0,0]);
  const updatedRaw = JSON.stringify({schema_version:3,client_build_id:43,files:[
    {path:"./app.js",kind:"javascript",size_bytes:updatedApp.length,sha256:createHash("sha256").update(updatedApp).digest("hex")},
    {path:"./pkg/reorsg_client_bg.wasm",kind:"wasm",size_bytes:updatedWasm.length,sha256:createHash("sha256").update(updatedWasm).digest("hex")},
  ]});
  const updatedCache = "reorsg-build-candidate-" + createHash("sha256").update(updatedRaw).digest("hex");
  let activeCacheName = cacheName;
  let cachedManifestBytes = raw;
  let unreadableManifest = false;
  let unreadableApp = false;
  const unreadableResponse = () => new Response(new ReadableStream({start(controller) {
    controller.error(new Error("Cached body could not be read"));
  }}));
  const context = createContext({
    URL, Response, TextDecoder, crypto:globalThis.crypto, indexedDB:{},
    self:{location:new URL("sw.js", scope), addEventListener(){},
      registration:{scope}, reorsgClientBuildState:async () => ({active:{cacheName:activeCacheName}})},
    caches:{has:async () => false, open:async name => ({
      match:async url => {
        if (name === updatedCache) {
          if (url === scope + "static_manifest.json") return new Response(updatedRaw);
          if (url === scope + "app.js") return new Response(updatedApp);
          if (url === scope + "pkg/reorsg_client_bg.wasm") return new Response(updatedWasm);
          return;
        }
        assert.equal(name, cacheName);
        if (url === scope + "static_manifest.json")
          return unreadableManifest ? unreadableResponse()
            : cachedManifestBytes === null ? undefined : new Response(cachedManifestBytes);
        if (url === scope + "app.js") return unreadableApp ? unreadableResponse() : new Response(app);
        if (url === scope + "unlisted.js") return new Response("unlisted cached program");
      },
      put:async () => assert.fail("Serving a fixed Build must not rewrite the cache"),
    })},
    fetch:async () => assert.fail("Unmatched fixed assets must not reach the network"),
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  const fetchFixed = path => {
    context.request = {url:scope+path, headers:new Map()};
    return runInContext("fetchDistributionFile(request, {request, clientId:'active'})", context);
  };
  assert.equal(distributionBaseUrl(scope+"builds/42/index.html"), scope);
  assert.equal(distributionBaseUrl(scope+"client.html"), scope+"client.html");
  assert.equal(bootstrapRecoveryUrl(scope+"builds/42/index.html").href, scope+"?repair=build");
  assert.equal(bootstrapRecoveryUrl(scope+"client.html").href, scope+"?repair=build");
  context.request = {url:scope+"client.html", mode:"navigate", headers:new Map()};
  const legacyPage = await runInContext("fetchDistributionFile(request, {request})", context);
  assert.equal(legacyPage.headers.get("Location"), scope);
  assert.equal(bootstrapRecoveryUrl(scope+"builds/42/index.html", "quest").href, scope+"?repair=quest");
  const cachedApp = await fetchFixed("builds/42/app.js");
  assert.equal(cachedApp.headers.get("Content-Type"), "text/javascript");
  assert.equal(await cachedApp.text(), app);
  assert.equal((await fetchFixed("builds/42/unlisted.js")).type, "error");
  assert.equal((await fetchFixed("builds/43/app.js")).type, "error");
  assert.equal((await fetchFixed("builds/42/missing.js")).type, "error");
  const directory = {getDirectoryHandle:async () => directory, getFileHandle:async name => {
    if (name === "app.js") return {getFile:async () => new Blob([app])};
    assert.equal(name, "static_manifest.json");
    return {getFile:async () => new Blob([raw])};
  }};
  context.self.navigator = {storage:{getDirectory:async () => directory}};
  unreadableApp = true;
  const restoredApp = await fetchFixed("builds/42/app.js");
  assert.equal(restoredApp.headers.get("Content-Type"), "text/javascript");
  assert.equal(await restoredApp.text(), app);
  unreadableManifest = true;
  assert.equal(await (await fetchFixed("builds/42/app.js")).text(), app);
  unreadableManifest = false;
  cachedManifestBytes = null;
  assert.equal(await (await fetchFixed("builds/42/app.js")).text(), app);
  assert.equal(cachedManifestBytes, null);
  const pwa = await fetchFixed("builds/42/manifest.webmanifest");
  assert.equal(pwa.headers.get("Location"), scope+"manifest.webmanifest");
  activeCacheName = updatedCache;
  assert.equal(await (await fetchFixed("builds/43/app.js")).text(), updatedApp);
  assert.deepEqual(new Uint8Array(await (await fetchFixed("builds/43/pkg/reorsg_client_bg.wasm")).arrayBuffer()), updatedWasm);
  assert.equal((await fetchFixed("builds/42/app.js")).type, "error");
});

test("Bootstrap repair prepares only the persisted fixed Build with its recorded manifest hash", async () => {
  const root = "https://client.test/";
  const version = "bootstrap-repair-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const raw = JSON.stringify({schema_version:3, client_version:version, client_build_id:id, files:[]});
  const hash = createHash("sha256").update(raw).digest("hex");
  let active = {id, manifestHash:hash};
  const legacy = JSON.stringify({schema_version:2,client_build_id:41,files:[]});
  let published = raw;
  const requested = [];
  const stored = [];
  const entries = new Map();
  const context = createContext({
    URL, Response, TextDecoder, TextEncoder, crypto:globalThis.crypto,
    self:{location:new URL("sw.js", root), registration:{scope:root}, addEventListener(){},
      reorsgClientBuildState:async () => ({active})},
    fetch:async url => {
      requested.push(url);
      return new Response(published);
    },
    caches:{has:async name => name === "legacy", open:async name => ({
      match:async url => name === "legacy" ? new Response(legacy) : entries.get(name)?.get(url)?.clone(),
      put:async (url, response) => {
      if (!entries.has(name)) entries.set(name, new Map());
      entries.get(name).set(url, response.clone());
      stored.push({name, url, body:await response.text()});
    }})},
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  const prepare = () => runInContext('prepareBootstrapInstall("owner", true)', context);
  published = raw + " ";
  assert.equal((await prepare()).reason, "fixed_build_manifest_conflict");
  assert.equal(stored.length, 0);
  published = raw;
  assert.equal((await prepare()).hash, hash);
  assert.deepEqual(requested, Array(2).fill(root + `builds/${id}/static_manifest.json`));
  assert.deepEqual(stored, [{name:"reorsg-build-candidate-" + hash, url:root+"static_manifest.json", body:raw}]);
  active = {id:41, manifestHash:createHash("sha256").update(legacy).digest("hex"), cacheName:"legacy"};
  requested.length = 0;
  const replacement = await prepare();
  assert.equal(replacement.replacing,true);
  assert.equal(replacement.previousId,41);
  assert.equal(replacement.hash,hash);
  assert.deepEqual(requested.map(String), [root+"static_manifest.json", root+`builds/${id}/static_manifest.json`]);
});

test("Bootstrap resumes the pinned initial Build from OPFS after candidate cache loss", async () => {
  const root = "https://client.test/";
  const path = "data/bootstrap-install.js";
  const bytes = "export {};";
  const digest = value => createHash("sha256").update(value).digest("hex");
  const version = "bootstrap-opfs-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const raw = JSON.stringify({schema_version:3, client_version:version, client_build_id:id,
    files:[{path:"./" + path, sha256:digest(bytes), size_bytes:Buffer.byteLength(bytes)}]});
  const hash = digest(raw);
  const initialStage = {phase:"staged", id, manifestHash:hash};
  const stored = new Map([
    [`game/versions/${id}/static_manifest.json`, raw],
    [`game/versions/${id}/` + path, bytes],
  ]);
  function directory(parts = []) {
    return {
      getDirectoryHandle:async name => directory([...parts, name]),
      getFileHandle:async name => {
        const key = [...parts, name].join("/");
        assert.ok(stored.has(key), "Only the pinned Build may be read: " + key);
        return {getFile:async () => new Blob([stored.get(key)])};
      },
    };
  }
  const cached = new Map();
  const context = createContext({
    URL, Response, TextDecoder, TextEncoder, crypto:globalThis.crypto,
    self:{location:new URL("sw.js", root), registration:{scope:root}, addEventListener() {},
      navigator:{storage:{getDirectory:async () => directory()}},
      reorsgClientBuildState:async () => ({initialStage})},
    caches:{has:async () => true, open:async name => {
      assert.equal(name, "reorsg-build-candidate-" + initialStage.manifestHash);
      return {match:async url => cached.get(url)?.clone(), put:async (url, response) => cached.set(url,response)};
    }},
    fetch:async () => assert.fail("Verified OPFS data is available without the network"),
    hash, id, request:{url:`${root}__bootstrap_install/${hash}/${path}`},
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  assert.equal((await runInContext('prepareInitialBootstrapInstall("owner")', context)).hash, hash);
  assert.equal(await (await runInContext('serveBootstrapInstallFile("owner", hash, request)', context)).text(), bytes);
  assert.equal(await cached.get(root + "static_manifest.json").text(), raw);
  assert.equal(await cached.get(root + path).text(), bytes);
  const invalid = Buffer.concat([Buffer.from('{"schema_version":3,"client_build_id":42,"files":[],"text":"'),
    Buffer.from([0xff]), Buffer.from('"}')]);
  stored.set(`game/versions/${id}/static_manifest.json`, invalid);
  context.invalidHash = digest(invalid);
  const invalidFromOpfs = await runInContext(
    "restoreFixedManifest(null, {id, manifestHash:invalidHash}, false)", context);
  assert.equal(invalidFromOpfs, null);
  cached.set(root + "static_manifest.json", new Response(invalid));
  const invalidFromCache = await runInContext(
    "caches.open('reorsg-build-candidate-' + hash).then(cache => cachedManifest(cache, invalidHash))", context);
  assert.equal(invalidFromCache, null);
  context.oversizedCache = {match:async () => ({blob:async () => ({
    size:8_000_001, arrayBuffer:() => assert.fail("Oversized cached manifests must not be materialized"),
  })})};
  assert.equal(await runInContext("cachedManifest(oversizedCache, hash)", context), null);
  const mismatched = JSON.stringify({...JSON.parse(raw), client_version:version + "-different"});
  initialStage.manifestHash = digest(mismatched);
  cached.set(root + "static_manifest.json", new Response(mismatched));
  await assert.rejects(runInContext('prepareInitialBootstrapInstall("owner")', context),
    {message:"client_build_id_mismatch"});
});

test("Bootstrap exposes Quest recovery only from the verified saved Build without falling back to the network", async () => {
  const root = "https://client.test/";
  const path = "data/bootstrap-quest-recovery.js";
  const bytes = "export {};";
  const digest = value => createHash("sha256").update(value).digest("hex");
  const raw = JSON.stringify({schema_version:3, client_build_id:42,
    files:[{path:"./"+path, sha256:digest(bytes), size_bytes:Buffer.byteLength(bytes)}]});
  const hash = digest(raw);
  let recoverySource = bytes;
  let manifestCached = true;
  let replaceAfterRead = false;
  let active = {id:42, manifestHash:hash, cacheName:"saved"};
  let pending = null;
  let storedSource = bytes;
  function directory() {
    return {getDirectoryHandle:async () => directory(),
      getFileHandle:async name => ({getFile:async () => new Blob([
        name === "static_manifest.json" ? raw : storedSource,
      ])})};
  }
  const context = createContext({
    URL, Response, TextDecoder, crypto:globalThis.crypto,
    self:{location:new URL("sw.js", root), registration:{scope:root}, addEventListener(){},
      navigator:{storage:{getDirectory:async () => directory()}},
      reorsgClientBuildState:async () => ({active, pending})},
    caches:{has:async name => name === "saved", open:async () => ({
      match:async url => {
        if (url === root + "static_manifest.json") return manifestCached ? new Response(raw) : undefined;
        const response = new Response(recoverySource);
        if (replaceAfterRead) recoverySource = "Different cached contents";
        return response;
      },
      put:async () => assert.fail("Quest recovery must not need a writable executable cache"),
    })},
    fetch:async () => assert.fail("Recovery must not read a different Build from the network"),
    file:{url:`${root}__bootstrap_install/${hash}/${path}`}, hash,
  });
  runInContext(await readFile(new URL("../web/sw.js", import.meta.url), "utf8"), context);
  assert.equal((await runInContext('prepareBootstrapRecovery("owner")', context)).hash, hash);
  const getModule = () => runInContext('serveBootstrapInstallFile("owner", hash, file)', context);
  pending = {};
  assert.equal((await runInContext('prepareBootstrapRecovery("owner")', context)).reason,
    "saved_recovery_update_in_progress");
  pending = null;
  assert.equal((await getModule()).type, "error");
  assert.equal((await runInContext('prepareBootstrapRecovery("owner")', context)).hash, hash);
  replaceAfterRead = true;
  assert.equal(await (await getModule()).text(), bytes);
  replaceAfterRead = false;
  manifestCached = false;
  recoverySource += " ";
  assert.equal((await runInContext('prepareBootstrapRecovery("owner")', context)).hash, hash);
  assert.equal(await (await getModule()).text(), bytes);
  recoverySource += " ";
  storedSource += " ";
  assert.equal((await getModule()).type, "error");
  recoverySource = bytes;
  active = {...active, id:43};
  assert.equal((await getModule()).type, "error");
});

test("Bootstrap opens the verified local Build without putting local state behind the network deadline", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const querySelector = name => {
    if (!nodes.has(name)) nodes.set(name, {addEventListener(){}});
    return nodes.get(name);
  };
  const navigations = [];
  const url = "https://client.test/play/";
  let recovery = false;
  const registration = {scope:url, active:{postMessage(_message, [port]) {
    assert.equal(querySelector("#boot-status").textContent, recovery
      ? "修復する配布データを確認しています…" : "保存済みデータを確認中です。");
    port.postMessage(recovery ? {ok:true,ready:true,hasActive:true,fixedBuildId:7,
      preparedBuild:{id:8,hash:"a".repeat(64),previousId:7,previousHash:"b".repeat(64)}} :
      {ok:true,ready:true,fixedBuildId:7});
    port.close();
  }}};
  const context = createContext({
    URL, MessageChannel, performance, clearTimeout, setTimeout,
    window:{isSecureContext:true}, document:{querySelector},
    navigator:{serviceWorker:{getRegistration:async () => registration, controller:registration.active}},
    location:{href:url,replace:path => navigations.push(path)},
  });
  runInContext(source.replace(/void boot\(\);\s*$/, ""), context);
  await runInContext("boot(false)", context);
  assert.deepEqual(navigations, [url + "builds/7/index.html"]);
  assert.equal(querySelector("#boot-retry").hidden, true);
  recovery = true;
  await runInContext("boot(true)", context);
  assert.equal(querySelector("#boot-replacement-apply").hidden, false);
  assert.equal(querySelector("#boot-replacement-apply").textContent, "取得済み更新を適用");
  assert.deepEqual(navigations, [url + "builds/7/index.html"]);

  let now = 0;
  const timers = [];
  context.performance = {now:() => now};
  context.setTimeout = (callback, delay) => { timers.push({callback, delay}); };
  const request = runInContext("requestBootstrap", context);
  let workerPort;
  const worker = {postMessage(_message, [port]) { workerPort = port; }};
  const startupTimeout = runInContext("STARTUP_UPDATE_CHECK_TIMEOUT_MS", context);
  const result = request(worker, "bootstrap-prepare", startupTimeout, new AbortController().signal,
    () => assert.fail("the worker sent no manifest response"));
  try {
    now = startupTimeout - 1;
    timers.shift().callback();
    assert.equal(timers[0].delay, 1);
    now = startupTimeout;
    timers.shift().callback();
    assert.equal((await result).reason, "startup_manifest_response_timeout");
  } finally {
    workerPort.close();
  }
});

test("Bootstrap passes file lists to older recovery Builds and selections to ZIP-capable Builds", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const context = createContext({
    URL, document:{querySelector(name) {
      if (!nodes.has(name)) nodes.set(name, {addEventListener(){}});
      return nodes.get(name);
    }},
    location:{href:"https://client.test/play/"},
  });
  runInContext(source.replace(/void boot\(\);\s*$/, ""), context);
  const dispatch = runInContext("importFromRecoveryBuild", context);
  const files = [{name:"fixture.png"}];
  const options = {confirmPlan:async (_entries, validate) => {
    const choices = new Set();
    await validate(choices);
    return choices;
  }};
  const oldest = {module:{async importRecoveryAssets(input, settings) {
    assert.equal(input.length, 1);
    assert.equal(input[0], files[0]);
    assert.ok(await settings.confirmPlan([]));
    return "old";
  }}};
  const intermediate = {module:{async importRecoveryAssets(selection, settings) {
    assert.equal(selection.files, files);
    const chosen = await settings.confirmPlan([], async () => {});
    assert.equal(typeof chosen.has, "function");
    return selection.kind;
  }}};
  const current = {module:{importRecoveryAssetSelection:selection => selection.kind}};
  assert.equal(await dispatch(oldest, {kind:"file", files}, options), "old");
  assert.equal(await dispatch(intermediate, {kind:"folder", files}, options), "folder");
  assert.equal(await dispatch({...intermediate, assetImportProtocol:2}, {kind:"zip", files}, options), "zip");
  assert.equal(dispatch(current, {kind:"zip", files}, options), "zip");
  assert.throws(() => dispatch(oldest, {kind:"zip", files}, options), {supportCode:"ASSET_IMPORT_METHOD_UNAVAILABLE"});
});

test("Bootstrap summarizes large asset imports without rendering paths or losing choices between pages", async () => {
  const source = await readFile(new URL("../web/shared/asset-import-ui.js", import.meta.url), "utf8");
  const nodes = new Map();
  const element = () => ({
    children:[], addEventListener() {},
    replaceChildren(...children) {this.children = children;},
    append(...children) {this.children.push(...children);},
  });
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  };
  const context = createContext({URL, document:{querySelector, createElement:element},
    location:{href:"https://client.test/play/"}});
  runInContext(source.replace(/^export /gm, ""), context);
  const render = runInContext("renderAssetImportResults", context);
  const entries = Array.from({length:40000}, (_, index) => ({
    label:`long/source/folder/file-${index}.png`,
    paths:[`internal/destination/file-${index}.png`],
    status:index < 51 ? "replacement" : "matched",
  }));
  const choices = new Set();
  render({querySelector}, entries, choices);
  assert.match(querySelector("#boot-asset-summary").textContent, /51 件/);
  const list = querySelector("#boot-asset-results");
  assert.equal(list.children.length, 50);
  const [checkbox, label] = list.children[0].children[0].children;
  assert.match(label, /file-0\.png/);
  assert.doesNotMatch(label, /long\/source|internal\/destination/);
  checkbox.checked = true;
  checkbox.onchange();
  querySelector("#boot-asset-next").onclick();
  assert.equal(list.children.length, 1);
  querySelector("#boot-asset-prev").onclick();
  assert.equal(list.children[0].children[0].children[0].checked, true);
  assert.equal(choices.size, 1);
  render({querySelector}, entries);
  assert.equal(querySelector("#boot-asset-details").open, false);
  assert.equal(list.children.length, 50);
});

test("Bootstrap cancels initial acquisition and waits for an explicit retry of the fixed Build", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const querySelector = name => {
    if (!nodes.has(name)) nodes.set(name, {
      addEventListener(_type, callback) {this.onClick = callback;},
      removeAttribute() {},
    });
    return nodes.get(name);
  };
  let reply;
  let requests = 0;
  const controller = {postMessage(message, [port]) {
    assert.equal(message.type, "bootstrap-prepare");
    requests++;
    reply = data => { port.postMessage(data); port.close(); };
  }};
  const attempts = [];
  const context = createContext({
    URL, MessageChannel, performance, AbortController, clearTimeout, setTimeout, document:{querySelector},
    navigator:{serviceWorker:{controller}}, location:{href:"https://client.test/play/"},
    attempt(prepared, signal) {
      assert.equal(signal.aborted, false);
      attempts.push(prepared.hash);
      return {ok:false,error:"fixture stopped before adoption"};
    },
  });
  runInContext(source.replace(/void boot();s*$/, ""), context);
  runInContext("acquirePrepared = (prepared, _repair, signal) => attempt(prepared, signal)", context);
  const first = runInContext("acquire(false)", context);
  querySelector("#boot-install-cancel").onClick();
  const hash = "a".repeat(64);
  reply({ok:true,id:7,hash});
  await first;
  assert.deepEqual(attempts, []);
  assert.match(querySelector("#boot-status").textContent, /中止しました/);
  assert.equal(querySelector("#boot-install-cancel").hidden, true);
  await runInContext("acquire(false)", context);
  assert.deepEqual(attempts, [hash]);
  assert.equal(requests, 1);
});

test("first Build installation reconciles a lost adoption reply against the stored generation", async () => {
  const sources = await Promise.all([
    readFile(new URL("../web/data/dictionary/initial-build-dictionary.js", import.meta.url), "utf8"),
    readFile(new URL("../web/data/bootstrap-install.js", import.meta.url), "utf8"),
  ]);
  const source = sources.join("\n");
  const script = source.replace(/^(?:import |export \{).*;\r?$/gm, "").replace(/^export /gm, "");
  const id = 7, hash = "a".repeat(64), dictionaryHash = "b".repeat(64);
  const dictionary = {generation_id:3, manifest_sha256:dictionaryHash};
  for (const matching of [true, false]) {
    let state = {initialStage:{phase:"staged", id, manifestHash:hash, dictionary:{hash:dictionaryHash, generation_id:3}}};
    const synced = [];
    const ok = value => ({ok:true,value});
    const context = createContext({
      init() {}, wasm:{}, setRustCore() {}, ASSET_STORAGE_WRITE_LOCKS:[], assetPolicy,
      withLocks:(_locks, work) => work(),
      reorsgClientBuildState:async update => { state = update?.(state) ?? state; return state; },
      navigator:{serviceWorker:{getRegistration:async () => ({scope:"https://client.test/"})}},
      readFixedClientBuild:async () => ok({generation:{supported_dictionary_schema_versions:[1]}}),
      fetchDictionaryPolicy:async () => ok({text:"schema_version: 2\nauto_update_default: false\nupdate_asset_dictionary: true\n"}),
      saveOperatorPolicy:async () => {},
      checkDictionaryRelease:async () => ok({hash:dictionaryHash, manifest:{dictionary_schema_version:1}}),
      stageDictionaryRelease:async () => ok({hash:dictionaryHash, generation:{generationId:3}}),
      requireSettledAssetOperations() {},
      checkedDictionaryReplacement:async () => ({record:dictionary}),
      stageClientBuild:async () => ok({cacheName:"candidate", unavailable:new Map(), managed:{revision:"managed"}}),
      verifyBuildDictionaryCompatibility:async () => ok(null),
      requestBuildWorker:async (_type, {candidate}) => {
        state = {active:{...candidate, ...(matching ? {} : {gameAssetsHash:"different"})}};
        return null;
      },
      syncDictionaryPointer:async record => synced.push(record),
      clearInitialDictionaryCache() {},
      boundary:async operation => ok(await operation()),
      ok, fail:error => ({ok:false,error}), id, hash,
    });
    runInContext(script, context);
    const result = await runInContext("installFirstBuild({id, hash})", context);
    assert.equal(result.ok, matching);
    assert.deepEqual(synced, matching ? [dictionary] : []);
    if (!matching) assert.equal(result.diagnostic, "worker_no_response");
  }
});

test("Bootstrap leaves interrupted initial acquisition waiting after a page restart", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const querySelector = name => {
    if (!nodes.has(name)) nodes.set(name, {addEventListener() {}});
    return nodes.get(name);
  };
  const scope = "https://client.test/play/";
  const controller = {postMessage(message, [port]) {
    assert.equal(message.type, "bootstrap-state");
    port.postMessage({ok:true, ready:false, hasActive:false, initialInterrupted:true});
    port.close();
  }};
  const context = createContext({
    URL, MessageChannel, performance, clearTimeout, setTimeout, document:{querySelector},
    window:{isSecureContext:true}, location:{href:scope},
    navigator:{serviceWorker:{controller, getRegistration:async () => ({scope, active:controller})}},
  });
  runInContext(source.replace(/void boot\(\);\s*$/, ""), context);
  await runInContext("boot(false)", context);
  assert.equal(querySelector("#boot-install").hidden,false);
  assert.equal(querySelector("#boot-install").textContent,"初回データの取得を再開");
  assert.equal(runInContext("initialAcquisitionPending", context),false);

  const record = {id:8, hash:"a".repeat(64), previousId:7, previousHash:"b".repeat(64)};
  const approval = {...record, activeRevision:3};
  const approvedLocation = {href:scope + "?repair=build&apply_prepared=" + record.hash};
  const storage = new Map([["reorsg-prepared-update-approval", JSON.stringify(approval)]]);
  const applied = [];
  const updateController = {postMessage(message, [port]) {
    assert.equal(message.type, "bootstrap-state");
    port.postMessage({ok:true, ready:true, fixedBuildId:7, hasActive:true, preparedBuild:record});
    port.close();
  }};
  const approvedContext = createContext({
    URL, MessageChannel, performance, clearTimeout, setTimeout, document:{querySelector},
    window:{isSecureContext:true}, location:approvedLocation,
    history:{replaceState(_state,_title,url) { approvedLocation.href = url.href; }},
    sessionStorage:{getItem:key => storage.get(key), removeItem:key => storage.delete(key)},
    navigator:{serviceWorker:{controller:updateController, getRegistration:async () => ({scope, active:updateController})}},
    applyCandidate:value => applied.push(JSON.parse(JSON.stringify(value))),
  });
  runInContext(source.replace(/void boot\(\);\s*$/, ""), approvedContext);
  runInContext("offerPreparedUpdate = () => {}; applyReplacement = applyCandidate", approvedContext);
  await runInContext("boot()", approvedContext);
  assert.deepEqual(applied,[approval]);
  assert.equal(storage.size,0);
  assert.equal(approvedLocation.href,scope + "?repair=build");
  await runInContext("boot()", approvedContext);
  assert.deepEqual(applied,[approval]);
});

test("Bootstrap offers partial use only after binding it to a separate user action", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const querySelector = name => {
    if (!nodes.has(name)) nodes.set(name, {
      addEventListener(_type, callback) {this.onClick = callback;},
      removeAttribute() {},
    });
    return nodes.get(name);
  };
  const scope = "https://client.test/play/";
  const controller = {postMessage(message, [port]) {
    assert.equal(message.type, "bootstrap-prepare");
    port.postMessage({ok:true, id:7, hash:"a".repeat(64)});
    port.close();
  }};
  const attempts = [];
  const context = createContext({
    URL, MessageChannel, performance, AbortController, clearTimeout, setTimeout, document:{querySelector},
    location:{href:scope}, navigator:{serviceWorker:{controller}},
    acquireCandidate(allowPartial) {
      attempts.push(allowPartial);
      return allowPartial ? {ok:false,kind:"storage_full",error:"fixture stopped before adoption"}
        : {ok:true,value:{requiresPartialConfirmation:true,unavailableCount:2,
          firstUnavailable:{path:"./assets/quest/42.json",kind:"missing"}}};
    },
  });
  runInContext(source.replace(/void boot\(\);\s*$/, ""), context);
  runInContext("acquirePrepared = (_prepared, _repair, _signal, allowPartial) => acquireCandidate(allowPartial)", context);
  await runInContext("acquire(false)", context);
  assert.deepEqual(attempts, [false]);
  assert.match(querySelector("#boot-status").textContent,
    /2 件.*assets\/quest\/42\.json.*配布先にファイルがありません/);
  const usePrepared = querySelector("#boot-use-prepared");
  assert.equal(usePrepared.hidden, false);
  usePrepared.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, [false, true]);
  assert.equal(usePrepared.hidden, true);
  assert.match(querySelector("#boot-status").textContent,/端末の空き容量が不足/);
  assert.equal(querySelector("#boot-retry").hidden,false);
});

test("Bootstrap reward recovery hides write actions when the reward ledger fails verification", async () => {
  const source = await readFile(new URL("../web/bootstrap/bootstrap.js", import.meta.url), "utf8");
  const nodes = new Map();
  const document = {createElement:() => ({}), querySelector(name) {
    if (!nodes.has(name)) nodes.set(name, {
      addEventListener(){}, children:[],
      append(node) { this.children.push(node); },
      set textContent(value) { this.text = value; this.children = []; },
      get textContent() { return this.text; },
    });
    return nodes.get(name);
  }};
  const action = document.querySelector("#boot-quest-action");
  action.onclick = () => assert.fail("Obsolete write action");
  const recovery = {inspect:async () => ({ok:false,kind:"reward_recovery_required",
    code:"QUEST_REWARD_RECOVERY_REQUIRED",error:"Invalid applied Run ledger"})};
  let confirmed = false;
  const confirmations = [];
  const reported = [];
  const context = createContext({document,recovery,URL,location:{href:"https://example.invalid/?repair=quest"},
    captureFailure:(...args) => reported.push(args),
    window:{confirm(text) { confirmations.push(text); return confirmed; }}});
  runInContext(source.replace('import("./shared/asset-import-ui.js")', 'Promise.resolve({installAssetImportUI:()=>({reset(){}})})')
    .replace(/void boot\(\);\s*$/, ""), context);
  runInContext("reportBootFailure = captureFailure", context);
  await runInContext("showQuestRecovery(recovery)", context);
  assert.equal(action.hidden,true);
  assert.equal(action.onclick,null);
  assert.match(document.querySelector("#boot-status").textContent,/QUEST_REWARD_RECOVERY_REQUIRED.*Invalid applied Run ledger/);
  assert.equal(reported[0][1].diagnostic, "QUEST_REWARD_RECOVERY_REQUIRED");
  const exception = new Error("IndexedDB read failed");
  recovery.inspect = async () => ({ok:false, error:"保存データは保持されています。",
    diagnostic:"quest_recovery_save_unverified", exception});
  await runInContext("showQuestRecovery(recovery)", context);
  assert.equal(reported[1][0], "inspect_quest_recovery");
  assert.equal(reported[1][1].exception, exception);
  recovery.inspect = async () => ({ok:true,value:{kind:"resume_confirmation",wave_index:3}});
  await runInContext("showQuestRecovery(recovery)", context);
  assert.match(document.querySelector("#boot-status").textContent,/Wave 3 の開始時点.*未保存の進行/);
  assert.equal(action.hidden,false);
  const plan = {items:[{item_id:4,before:100,reduction:2}],episode:[]};
  recovery.inspect = async () => ({ok:true,value:{kind:"reward",result:{
    quest_run_id:9,reward_applied:false,fixed_rewards:[{item_id:1,count:2}],
    drops:[{item_id:5,count:3}],gold_reward:{item_id:2,count:7},episode_pt_by_character_id:{"1001":6},
  }}});
  const requests = [];
  recovery.reward = async (...args) => {
    assert.equal(args[3](), true);
    requests.push(args.slice(0,3));
    return args[2] ? {ok:false,kind:"read_only_recovery",error:"Cannot verify the saved state"}
      : {ok:false,kind:"capacity",plan,error:"Not enough capacity"};
  };
  await runInContext("showQuestRecovery(recovery)", context);
  const rewards = document.querySelector("#boot-quest-rewards");
  assert.equal(rewards.hidden,false);
  assert.deepEqual(rewards.children.map(item => item.textContent),
    ["固定報酬 Item ID 1 × 2","ドロップ Item ID 5 × 3","Gold × 7"]);
  assert.deepEqual(requests,[[9,false,null]]);
  assert.equal(confirmations.length, 0);
  await action.onclick();
  assert.deepEqual(requests,[[9,false,null],[9,false,null]]);
  assert.match(confirmations[0],/Item ID 4（残高 100）を 2 減らす/);
  confirmed = true;
  const obsoleteSubmit = action.onclick;
  const receiving = obsoleteSubmit();
  const retry = document.querySelector("#boot-retry");
  assert.equal(retry.disabled,true);
  assert.equal(document.querySelector("#boot-repair").disabled,true);
  await action.onclick();
  await receiving;
  assert.deepEqual(requests,[[9,false,null],[9,false,null],[9,false,null],[9,false,plan]]);
  assert.equal(Boolean(retry.disabled),false);
  assert.equal(action.hidden,true);
  await obsoleteSubmit();
  assert.equal(requests.length, 4);
  recovery.inspect = async () => ({ok:true,value:{kind:"home"}});
  runInContext("replacement = {id:10}", context);
  await runInContext("showQuestRecovery(recovery)", context);
  assert.match(document.querySelector("#boot-status").textContent,/候補Buildの適用条件を再確認できます/);
  assert.equal(rewards.hidden,true);
});

test("startup update discovery expires and aborts its requests without waiting for the update lock", async t => {
  const saved = ["window", "navigator", "document", "fetch", "performance"].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis,key,descriptor);
      else delete globalThis[key];
    }
  });
  const signals = [];
  let onPageShow;
  let onOnline;
  let readUpdatePreference = async () => new Blob(["auto_update: true\n"]);
  const mocks = {
    window:{isSecureContext:true,addEventListener(type,callback) {
      if (type === "pageshow") onPageShow = callback;
      if (type === "online") onOnline = callback;
    }, removeEventListener(type) { if (type === "pageshow") onPageShow = undefined; }},
    document:{querySelectorAll:() => [],querySelector:() => null,addEventListener(){}},
    navigator:{
      serviceWorker:{addEventListener(){}},
      locks:{request:() => assert.fail("expired discovery requested the lock")},
      storage:{async getDirectory() { return {
        async getDirectoryHandle() { return {
          async getFileHandle(name) {
            if (name !== "config_cfg_override.yaml") throw new DOMException("Missing", "NotFoundError");
            return {getFile:() => readUpdatePreference()};
          },
        }; },
      }; }},
    },
    fetch:async (_url, options) => {
      signals.push(options.signal);
      return new Promise(resolve => options.signal.addEventListener("abort", () => resolve(new Response("late"))));
    },
  };
  for (const [key, value] of Object.entries(mocks)) Object.defineProperty(globalThis,key,{configurable:true,value});
  mocks.document.removeEventListener = () => {};
  const begin = installClientBuildUpdate(() => true, () => {});
  const active = {id:7,manifestHash:"a".repeat(64)};
  let now = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => now}});
  const setTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (callback, delay) => { timers.push({callback, delay}); };
  let early;
  try {
    early = startStartupManifestRequest();
    now += 2499;
    timers.shift().callback();
    assert.equal(timers[0].delay, 1);
    assert.equal(early.signal.aborted, false);
    now += 1;
    timers.shift().callback();
  } finally {
    globalThis.setTimeout = setTimeout;
  }
  assert.equal((await early.ready).status, "timeout");
  assert.equal(early.signal.aborted, true);

  for (const elapsed of [2500, 2501]) {
    const request = startStartupManifestRequest();
    const result = discoverStartupUpdates(active, request);
    now += elapsed;
    onPageShow();
    assert.deepEqual(await result, [null,null,null]);
    assert.equal(request.signal.aborted, true);
    assert.equal(onPageShow, undefined);
    await new Promise(resolve => setImmediate(resolve));
  }

  let sendHeaders;
  let body;
  globalThis.fetch = async () => new Response(null, {status:503});
  let startPreferenceRead, finishPreferenceRead;
  const readingPreference = new Promise(resolve => { startPreferenceRead = resolve; });
  readUpdatePreference = () => new Promise(resolve => {
    finishPreferenceRead = resolve;
    startPreferenceRead();
  });
  const superseded = startStartupManifestRequest();
  const supersededResult = discoverStartupUpdates(active, superseded);
  await readingPreference;
  superseded.cancel();
  globalThis.fetch = () => assert.fail("superseded discovery issued a follow-up request");
  finishPreferenceRead(new Blob(["auto_update: true\n"]));
  assert.deepEqual(await supersededResult, [null,null,null]);
  readUpdatePreference = async () => new Blob(["auto_update: true\n"]);

  globalThis.fetch = () => new Promise(resolve => { sendHeaders = resolve; });
  const request = startStartupManifestRequest();
  now += 2499;
  sendHeaders(new Response(new ReadableStream({start(controller) { body = controller; }})));
  assert.equal((await request.ready).status, "response");
  now += 10000;
  assert.equal(onPageShow, undefined);
  assert.equal(request.signal.aborted, false);
  body.enqueue(new TextEncoder().encode("manifest body"));
  body.close();
  assert.equal(await (await request.response).value.text(), "manifest body");

  let rejectOldLock;
  let lockRequests = 0;
  mocks.navigator.locks.request = async (_name,_options,run) => {
    if (++lockRequests === 1) return new Promise((_resolve,reject) => { rejectOldLock = reject; });
    return run({});
  };
  globalThis.fetch = async () => new Response(null,{status:503});
  begin(active, startStartupManifestRequest());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lockRequests,1);
  begin({...active,active_revision:2}, startStartupManifestRequest());
  rejectOldLock(new Error("superseded lock"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lockRequests,2,"the new Active retains its startup results while the old check stops");

  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return new Response(null, {status:503});
  };
  let acquireLock;
  const locking = new Promise(resolve => { acquireLock = resolve; });
  mocks.navigator.locks.request = async (_name, _options, run) => {
    acquireLock(() => run({}));
  };
  onOnline();
  const grantLock = await locking;
  readUpdatePreference = async () => new Blob(["auto_update: false\n"]);
  await grantLock();
  assert.equal(reads, 0, "automatic checks must confirm settings after acquiring the update lock");
});

test("a failed peer Runtime stop cannot acknowledge a subsequent Client update freeze", t => {
  let receive;
  let stops = 0;
  let reloads = 0;
  const settings = {inert:false};
  const globals = {
    window:{isSecureContext:true,addEventListener(){}},
    document:{body:{inert:false},querySelectorAll:selector => selector === "dialog[open]" ? [settings] : [],
      querySelector:() => null,addEventListener(){}},
    navigator:{locks:{},serviceWorker:{addEventListener(_type, listener) { receive = listener; }}},
    location:{reload() { reloads++; }},
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  installClientBuildUpdate(() => true, () => { stops++; throw new Error("Runtime stop failed"); });
  const replies = [];
  const freeze = {data:{type:"client-build-freeze"},ports:[{postMessage:reply => replies.push(reply)}]};
  receive(freeze);
  receive(freeze);
  assert.equal(stops,1);
  assert.deepEqual(replies,[{stopped:false},{stopped:false}]);
  assert.equal(document.body.inert,true);
  assert.equal(settings.inert,true);
  receive({data:{type:"client-build-reload"}});
  assert.equal(reloads,1);
});

test("PWA update recovery opens the same-scope Bootstrap only from a safe state", t => {
  let click;
  let safe = false;
  const opened = [];
  const link = {addEventListener(_type, handler) { click = handler; }};
  const status = {textContent:""};
  const globals = {
    window:{isSecureContext:true,addEventListener(){}},
    document:{querySelectorAll:selector => selector === "[data-client-build-recovery]" ? [link]
      : selector === "[data-client-build-status]" ? [status] : [],querySelector:() => null,addEventListener(){}},
    navigator:{locks:{},serviceWorker:{addEventListener(){}}},
    location:{href:"https://client.test/play/builds/42/index.html"},
  };
  for (const [key,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  installClientBuildUpdate(() => safe, () => assert.fail("The application owns recovery navigation"), undefined,
    () => false, {openRecovery:target => opened.push(target.href)});
  assert.equal(link.href,"https://client.test/play/?repair=build");
  let prevented = 0;
  const activate = () => click({preventDefault(){ prevented++; }});
  activate();
  assert.deepEqual(opened,[]);
  assert.match(status.textContent,/処理を終えてから/);
  safe = true;
  activate();
  activate();
  assert.deepEqual(opened,["https://client.test/play/?repair=build"]);
  assert.equal(prevented,3);
});

test("automatic dictionary application stops before contacting the operator when disabled locally", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let automatic = false;
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
    selectClientBuild(null);
  });
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{
    storage:{getDirectory:async () => ({
      getDirectoryHandle:async () => ({
        async getFileHandle(name) {
          if (name !== "config_cfg_override.yaml") throw new DOMException("Missing", "NotFoundError");
          return {getFile:async () => new Blob([`auto_update: true\nupdate_asset_dictionary: ${automatic}\n`])};
        },
      }),
    })},
  }});
  selectClientBuild({dictionary:{dictionary_version:5}});
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected request"));
  const result = await applyPublishedDictionary({
    release:{manifest:{dictionary_version:6}},
    stopRuntime:() => assert.fail("unexpected stop"),
  });
  assert.deepEqual(result.value, {changed:false});
  assert.equal(network.mock.callCount(), 0);
  automatic = true;
  network.mock.mockImplementation(async path => {
    assert.equal(path, "./config.cfg");
    automatic = false;
    return new Response(null, {status:503});
  });
  const canceled = await applyPublishedDictionary({stopRuntime:() => assert.fail("unexpected stop")});
  assert.deepEqual(canceled.value, {changed:false});
  assert.equal(network.mock.callCount(), 1);
  automatic = true;
  const controller = new AbortController();
  network.mock.mockImplementation(async (_path, options) => {
    assert.equal(options.signal, controller.signal);
    controller.abort();
    return new Response(null, {status:503});
  });
  await assert.rejects(applyPublishedDictionary({signal:controller.signal, stopRuntime:() => assert.fail("unexpected stop")}),
    {name:"AbortError"});
});

test("OPFS log preserves committed bytes, serializes appends and exports a stable snapshot", async t => {
  let stored = null;
  let failClose = false;
  let queued = Promise.resolve();
  const handle = {
    getFile:async () => new Blob([stored]),
    async createWritable({keepExistingData}) {
      assert.equal(keepExistingData, true);
      let next;
      return {
        async write({position, data}) {
          assert.equal(position, new Blob([stored]).size);
          next = stored + data;
        },
        async close() {
          if (failClose) throw new DOMException("full", "QuotaExceededError");
          stored = next;
        },
        async abort() {},
      };
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => original ? Object.defineProperty(globalThis, "navigator", original) : delete globalThis.navigator);
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{
    locks:{request(name, options, work) {
      assert.equal(name, "client-error-log");
      assert.equal(options.mode, "exclusive");
      const current = queued.then(work);
      queued = current.catch(() => {});
      return current;
    }},
    storage:{getDirectory:async () => ({getDirectoryHandle:async name => {
      assert.equal(name, "log");
      return {getFileHandle:async (filename, {create}) => {
        assert.equal(filename, "error.log");
        if (stored === null) {
          if (!create) throw new DOMException("missing", "NotFoundError");
          stored = "";
        }
        return handle;
      }};
    }})},
  }});
  await initializeLogFile();
  assert.equal(await (await snapshotLog()).blob.text(), "");
  stored = Buffer.concat([Buffer.from('{"level":"ERROR","error_code":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  const invalidEncoding = await snapshotLog();
  assert.equal(invalidEncoding.incomplete, true);
  assert.deepEqual(Buffer.from(await invalidEncoding.blob.arrayBuffer()), stored);
  stored = '{"level":"ERROR"';
  const first = '{"level":"ERROR","error_code":"FIRST"}\n';
  const second = '{"level":"ERROR","error_code":"SECOND"}\n';
  await Promise.all([appendLogLine(first), appendLogLine(second)]);
  await initializeLogFile();
  const snapshot = await snapshotLog();
  assert.equal(snapshot.incomplete, true);
  assert.equal(await snapshot.blob.text(), '{"level":"ERROR"\n' + first + second);
  failClose = true;
  await assert.rejects(appendLogLine(first), {name:"QuotaExceededError"});
  assert.equal(await (await snapshotLog()).blob.text(), await snapshot.blob.text());
  failClose = false;
  await appendLogLine(first);
  assert.equal(await snapshot.blob.text(), '{"level":"ERROR"\n' + first + second);
  const document = {querySelector:() => null, querySelectorAll:() => []};
  for (const [key, value] of Object.entries({addEventListener() {}, document})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  startErrorLog();
  failClose = true;
  assert.equal(await reportError("CLIENT_BUILD_UPDATE_FAILED"),false);
  failClose = false;
  assert.equal(await reportError("CLIENT_BUILD_UPDATE_FAILED"),true);
  assert.match(stored,/CLIENT_BUILD_UPDATE_FAILED/);
  const state = {scene:{scene:"gacha",assets:{se:{broken:{file:"broken"},absent:{file:"absent"},
    header:{file:"./assets/audio/effect.hca"}}}},
    audio:new Map(),ready:new Set(),
    assets:{async audio({file}) {
      if (file === "absent") throw new DOMException("Optional file missing", "NotFoundError");
      if (file.endsWith(".hca")) throw Object.assign(new Error("header_invalid: Truncated HCA"), {supportCode:"header_invalid", assetPath:file});
      throw new Error("Decoder rejected input");
    }}};
  const view = Object.assign(Object.create(SceneView.prototype), {current:state,
    onError:() => assert.fail("Optional audio must not interrupt the Scene")});
  await view.playAudio(state,"se.broken","se");
  await view.playAudio(state,"se.broken","se");
  await view.playAudio(state,"se.absent","se");
  await view.playAudio(state,"se.header","se");
  await reportError("CLIENT_BUILD_UPDATE_FAILED");
  const diagnostics = stored.split("\n").filter(line => line.includes('"diagnostic":"scene_audio_preparation_failed"'));
  assert.equal(diagnostics.length,1);
  assert.equal(JSON.parse(diagnostics[0]).context.data_type,"se");
  const header = stored.split("\n").map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(event => event?.error_code === "header_invalid");
  assert.equal(header.context.audio_diagnostic,"truncated_hca");
  assert.equal(header.context.path,"assets/audio/effect.hca");
  assert.equal(header.context.scene,"gacha");
});
