import core from "../support/wasm-core.mjs";
import {setRustCore} from "../../web/shared/rust-core.js";
import assert from "node:assert/strict";
import test from "node:test";
import {LocalDeletion} from "../../web/data/local-deletion/local-deletion.js";
import {installAudioSettings, readAudioSettings} from "../../web/audio/audio-settings.js";
import {allocateLocalId,assetImportTransaction,bindLocalOperationSession,deletionPolicy,generation,guardedWrite,localOperationSession,offlineTransaction,OFFLINE_SAVE_CHANNEL,verifyLocalOperationSession} from "../../web/data/storage/offline-store.js";
import {prepareDecodedAudio} from "../../web/audio/decoded-audio.js";
import {SceneAssets} from "../../web/scene/scene-assets.js";
import {browser} from "../support/storage-fixtures.mjs";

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
