import core from "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
import {webcrypto, createHash} from "node:crypto";
import {displayInitialProgressScene} from "../../web/scene/startup/initial-progress-scene.js";
import {confirmCriticalSceneFiles, SceneView} from "../../web/scene/rendering/scene-view.js";
import {loadSceneModel} from "../../web/scene/assets/scene-resources.js";
import {createGameDataPreparation} from "../../web/game-data/catalog/game-data-preparation.js";
import {titlePreparation} from "../../web/startup/title-preparation.js";
import {checkDistributionRevision, prepareDistribution, readVerifiedScene} from "../../web/distribution/distribution.js";
import {createDistributionScenes} from "../../web/distribution/distribution-scenes.js";
import {collectDistributionFiles} from "../../web/distribution/distribution-downloads.js";
import {validateStaticSources} from "../../web/distribution/static-source-validation.js";
import {connectTrialAssets, serveTrialAssets} from "../../web/distribution/build/trial/trial-asset-channel.js";
import {allocateLocalId, assetWriterTransaction} from "../../web/storage/offline-store.js";
import {collectTrialModules, rewriteTrialImports} from "../../web/distribution/build/trial/trial-module-graph.js";
import {selectClientBuild, selectedClientBuild} from "../../web/distribution/build/runtime/client-build-storage.js";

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
    readFile(new URL("../../web/" + path, import.meta.url), "utf8")));
  assert.ok(modules.has("reorsg-trial/graphics/webgl-renderer.js"));
  assert.ok(modules.has("reorsg-trial/audio/trial-audio.js"));
  assert.ok(modules.has("reorsg-trial/distribution/build/trial/trial-asset-channel.js"));
  for (const source of modules.values())
    assert.doesNotMatch(source, /(^[ \t]*import[ \t]*|\bfrom[ \t]+)["']\.\.?\//m);
  assert.throws(() => rewriteTrialImports("scene/trial-scene-renderer.js", 'import "https://example.test/remote.js";'),
    /Unsupported import/);
  const dynamic = rewriteTrialImports("scene/trial-scene-renderer.js", 'const module = await import("./next.js");', {includeDynamic:true});
  assert.deepEqual([...dynamic.imports], ["scene/next.js"]);
  assert.match(dynamic.code, /import\("reorsg-trial\/scene\/next\.js"\)/);
});

test("published Client entry points resolve static dependencies without retired import modules", async () => {
  const roots = ["app.js", "data/bootstrap-install.js", "data/bootstrap-quest-recovery.js", "data/bootstrap-asset-import.js",
    "distribution/build/trial/client-build-trial.js", "distribution/build/runtime/client-build-startup.js"];
  const modules = new Map(await collectTrialModules(roots, path => {
    assert.ok(!path.startsWith("asset-import/legacy/"), `Published Client depends on ${path}`);
    const source = path === "pkg/reorsg_client.js" ? "../../target/contract-wasm/reorsg_client.js" : "../../web/" + path;
    return readFile(new URL(source, import.meta.url), "utf8");
  }));
  for (const path of ["storage/offline-store.js", "distribution/distribution.js",
    "game-data/dictionary/release/dictionary-release.js", "storage/deletion/local-deletion.js",
    "quest/admission/quest-entry.js", "quest/battle/quest-battle-controller.js",
    "asset-import/recovery/recovery-import-plan.js", "asset-import/direct/asset-direct-placement.js",
    "quest/admission/quest-sortie-view.js", "economy/unit-detail-view.js", "economy/initial-ownership-view.js"]) {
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
  const source = await readFile(new URL("../../web/sw.js", import.meta.url), "utf8");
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

test("Bootstrap restores a fixed Build shell from verified OPFS without network access", async () => {
  const worker = await readFile(new URL("../../web/sw.js", import.meta.url), "utf8");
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
      await readFile(new URL("../test_assets/client/assets/fallback_assets/character.png", import.meta.url))]];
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
  const worker = await readFile(new URL("../../web/sw.js", import.meta.url), "utf8");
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
  const worker = await readFile(new URL("../../web/sw.js", import.meta.url), "utf8");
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
    await import("../../web/app.js");await new Promise(resolve=>setImmediate(resolve));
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
