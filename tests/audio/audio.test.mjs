import core from "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {AudioSystem, HcaWorker} from "../../web/audio/audio-system.js";
import {verifyTrialAudio} from "../../web/audio/trial-audio.js";
import {setRustCore} from "../../web/shared/rust-core.js";

test("ADX audio prepares PCM without touching the HCA key cache or save state", async t => {
  const globals = {
    navigator:{get storage() { assert.fail("ADX does not read HCA storage"); }},
    indexedDB:{open() { assert.fail("ADX does not read the deletion generation"); }},
    Worker:class {
      postMessage(request) {
        if (request.type === "open") {
          assert.equal(request.codec,"adx");
          assert.equal(request.cachedKey,"");
        }
        const value = request.type === "open"
          ? {sampleRate:22_050,channels:2,verifiedKey:""}
          : {pcm:Float32Array.of(0.25, 0.25),eof:true};
        queueMicrotask(() => this.onmessage({data:{id:request.id,ok:true,value}}));
      }
      terminate() {}
    },
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    t.after(() => previous ? Object.defineProperty(globalThis,name,previous) : delete globalThis[name]);
    Object.defineProperty(globalThis,name,{configurable:true,value});
  }
  const audio = new AudioSystem();
  const decoded = await audio.prepareBytes(new Uint8Array([0]), "a".repeat(64), "fixture.adx", "adx");
  assert.equal(decoded.channels,2);
});

test("cancelling a pending decode closes its Worker and rejects outstanding requests", async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  t.after(() => descriptor ? Object.defineProperty(globalThis,"Worker",descriptor) : delete globalThis.Worker);
  let terminated = 0;
  Object.defineProperty(globalThis, "Worker", {configurable:true, value:class {
    postMessage() {}
    terminate() { terminated++; }
  }});
  const decoder = new HcaWorker();
  const controller = new AbortController();
  const pending = decoder.request("open", {}, [], controller.signal);
  controller.abort();
  await assert.rejects(pending, {name:"AbortError"});
  assert.equal(terminated,1);
  assert.equal(decoder.pending.size,0);
  await assert.rejects(decoder.request("pull"), /closed/);
});

test("WASM PCM channels cross the typed-array boundary in stereo order", () => {
  const pcm = new core.StereoPcm(new Float32Array([1,2,3,4]),22050);
  try {
    assert.deepEqual([...pcm.channel(0)],[1,3]);
    assert.deepEqual([...pcm.channel(1)],[2,4]);
    const samples = new Float32Array(4);
    pcm.copy_channel(0, samples.subarray(0, 2));
    pcm.copy_channel(1, samples.subarray(2));
    assert.deepEqual([...samples], [1,3,2,4]);
    assert.throws(() => pcm.copy_channel(0, samples), /Invalid audio channel length/);
  } finally {pcm.free();}
});

test("failed Web Audio setup releases Rust playback slots", async () => {
  const audio = new AudioSystem();
  let attempts = 0;
  audio.context = {state:"running",createGain(){attempts++;throw new Error("synthetic gain failure");},close(){}};
  try {
    for(let i=0;i<7;i++) await assert.rejects(audio.play({hash:"effect"},"se"),/synthetic gain failure/);
    assert.equal(attempts,7);
  } finally {audio.destroy();audio.destroy();}
});

test("an obsolete Quest audio request cannot schedule its first PCM buffer", async () => {
  const errors = [];
  const audio = new AudioSystem({onError:error => errors.push(error)});
  audio.context = {state:"running", currentTime:0, destination:{}, close() {},
    createGain:() => ({gain:{}, connect(){}, disconnect(){}}),
    createBuffer() { assert.fail("stale PCM reached Web Audio"); }};
  let finishPull;
  let markPull;
  const pulling = new Promise(resolve => { markPull = resolve; });
  let closed = 0;
  let current = true;
  const worker = {
    request:() => new Promise(resolve => { finishPull = resolve; markPull(); }),
    close() { closed++; },
  };
  try {
    const voice = audio.play({hash:"quest-voice", sampleRate:22050, open:async () => worker},
      "voice", null, () => current);
    await pulling;
    current = false;
    finishPull({pcm:new Float32Array([0,0]), eof:true});
    assert.deepEqual(await voice, {ok:false,error:"stale_audio",state:"not_requested"});
    assert.equal(closed,1);
    current = true;
    let failRequest;
    const failingPull = new Promise(resolve => {
      worker.request = () => new Promise((_resolve, reject) => { failRequest = reject; resolve(); });
    });
    const obsolete = audio.play({hash:"quest-voice", sampleRate:22050, open:async () => worker},
      "voice", null, () => current);
    await failingPull;
    current = false;
    failRequest(new Error("Decoder rejected obsolete request"));
    assert.deepEqual(await obsolete, {ok:false,error:"stale_audio",state:"not_requested"});
    assert.deepEqual(errors,[]);
    assert.equal(closed,2);
  } finally { audio.destroy(); }
});

test("leaving a Scene aborts a transient decoder before it opens", async () => {
  const audio = new AudioSystem();
  audio.context = {state:"running", destination:{}, close(){},
    createGain:() => ({gain:{}, connect(){}, disconnect(){}})};
  try {
    let opening;
    const voice = audio.play({hash:"voice", open(signal) {
      opening = signal;
      return new Promise((_resolve,reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }}, "voice");
    assert.equal(opening.aborted,false);
    audio.transition();
    assert.equal(opening.aborted,true);
    assert.deepEqual(await voice, {ok:false,error:"stale_audio",state:"not_requested"});
    assert.equal(audio.playbacks.size,0);

    const slots = [];
    let closed = 0;
    const open = () => new Promise(resolve => slots.push(resolve));
    const stale = audio.play({hash:"old-effect", open}, "se");
    audio.transition();
    const replacements = Array.from({length: 5}, (_, i) => audio.play({hash:`next-${i}`, open}, "se"));
    slots.shift()({request:() => assert.fail("stale decoder must never be pulled"), close(){closed++;}});
    assert.deepEqual(await stale, {ok:false,error:"stale_audio",state:"not_requested"});
    assert.equal(closed,1);
    const overflow = await audio.play({hash:"overflow", open:() => assert.fail("no free SE reservation")}, "se");
    assert.equal(overflow.dropped,true);
    audio.transition();
    for (const finish of slots) finish({request:() => assert.fail("stale decoder must never be pulled"), close(){closed++;}});
    assert.ok((await Promise.all(replacements)).every(result => result.error === "stale_audio"));
    assert.equal(closed,6);
  } finally {audio.destroy();}
});

test("matching BGM can finish its in-flight initial decode for the new Scene", async () => {
  const audio = new AudioSystem();
  let started = 0;
  let finishOpen;
  const original = new AbortController();
  const resource = {hash:"shared-bgm", sampleRate:22_050, assetPath:"./assets/old.hca",
    open:() => new Promise(resolve => { finishOpen = resolve; })};
  audio.context = {state:"running", currentTime:0, destination:{}, close(){},
    createGain:() => ({gain:{}, connect(){}, disconnect(){}}),
    createBuffer:(_channels, length) => ({length, getChannelData:() => new Float32Array(length)}),
    createBufferSource:() => ({connect(){}, disconnect(){}, stop(){}, start(){ started++; }})};
  try {
    const first = audio.play(resource,"bgm",null,() => !original.signal.aborted);
    audio.transition(resource.hash);
    original.abort();
    const same = {...resource, assetPath:"./assets/new.hca", open:() => assert.fail("Same BGM must not reopen")};
    const nextScene = new AbortController();
    assert.equal((await audio.play(same,"bgm",null,() => !nextScene.signal.aborted)).ok,true);
    finishOpen({request:async () => ({pcm:Float32Array.of(0.25,0.25),eof:false}),close(){}});
    assert.equal((await first).state,"playing");
    assert.equal(audio.bgm.assetPath,same.assetPath);
    assert.equal(started,1);
    const inherited = audio.bgm;
    audio.transition(null);
    nextScene.abort();
    audio.context.resume = async () => {};
    await audio.unlock();
    assert.equal(audio.bgm,inherited);
    assert.equal(started,1);
  } finally { audio.destroy(); }
});

test("hiding during an audio resume still leaves the audio context suspended", async () => {
  const audio = new AudioSystem();
  const calls = [];
  let finishResume;
  let waitForResume;
  const resumeStarted = new Promise(resolve => { waitForResume = resolve; });
  const context = {
    state:"running",
    async suspend() { calls.push("suspend"); this.state = "suspended"; },
    async resume() {
      calls.push("resume");
      await new Promise(resolve => { finishResume = resolve; waitForResume(); });
      this.state = "running";
    },
    close() {},
  };
  audio.context = context;
  try {
    await audio.setForeground(false);
    const resumed = audio.setForeground(true);
    await resumeStarted;
    const hidden = audio.setForeground(false);
    finishResume();
    await Promise.all([resumed, hidden]);
    assert.deepEqual(calls, ["suspend","resume","suspend"]);
    assert.equal(context.state, "suspended");
    await Promise.all([audio.setForeground(true), audio.setForeground(false)]);
    await audio.unlock();
    assert.deepEqual(calls, ["suspend","resume","suspend"]);
    assert.equal(context.state, "suspended");
  } finally { audio.destroy(); }
});

test("permission-pending BGM keeps its prepared PCM until unlock or replacement", async t => {
  const calls = [];
  const audio = new AudioSystem();
  const worker = {
    async request(command) {
      calls.push(command);
      return {pcm:new Float32Array(2 * 11025), eof:false};
    },
    close() { calls.push("close"); },
  };
  const resource = {hash:"bgm", sampleRate:22050, assetPath:"./assets/old.hca",
    async open() { calls.push("open"); return worker; }};
  audio.context = {
    state:"suspended", currentTime:0, destination:{}, close() {},
    async resume() { this.state = "running"; },
    createGain:() => ({gain:{}, connect(){}, disconnect(){}}),
    createBuffer:(_channels, length) => ({length, getChannelData:() => new Float32Array(length)}),
    createBufferSource:() => ({
      connect(){}, disconnect(){}, stop(){},
      start() { calls.push("start"); },
    }),
  };
  try {
    const discarded = await audio.prepareBgmPlayback(resource);
    discarded.dispose();
    assert.deepEqual(calls, ["open","pull","close"]);
    calls.length = 0;
    const prepared = await audio.prepareBgmPlayback(resource);
    assert.deepEqual(calls, ["open","pull"]);
    const previousScene = new AbortController();
    const pendingResult = await audio.play(resource, "bgm", prepared, () => !previousScene.signal.aborted);
    assert.equal(pendingResult.error, "permission_pending");
    assert.equal(pendingResult.state, "permission_pending");
    audio.transition(resource.hash);
    previousScene.abort();
    const sameContent = {...resource, assetPath:"./assets/new.hca"};
    assert.equal(await audio.prepareBgmPlayback(sameContent), null);
    assert.equal((await audio.play(sameContent, "bgm")).ok, true);
    audio.invalidateAsset({path:resource.assetPath, old_hash:resource.hash});
    assert.deepEqual(calls, ["open","pull"]);
    assert.equal((await audio.unlock()).state, "playing");
    assert.deepEqual(calls, ["open","pull","start"]);
    const active = audio.bgm;
    assert.equal(active.assetPath, sameContent.assetPath);
    audio.transition(resource.hash);
    assert.equal((await audio.play(resource, "bgm")).ok, true);
    audio.invalidateAsset({path:sameContent.assetPath, old_hash:sameContent.hash});
    assert.equal(audio.bgm, active);
    assert.equal(active.assetPath, resource.assetPath);
    assert.deepEqual(calls, ["open","pull","start"]);
    const createGain = audio.context.createGain;
    audio.context.createGain = () => ({
      connect() { throw new Error("BGM gain connection failed"); }, disconnect(){},
    });
    let replacementClosed = false;
    await assert.rejects(audio.prepareBgmPlayback({hash:"next",sampleRate:22050,open:async () => ({
      async request() { return {pcm:new Float32Array([0,0]),eof:false}; },
      close() { replacementClosed = true; },
    })}),/BGM gain connection failed/);
    assert.equal(replacementClosed,true);
    assert.equal(audio.bgm,active);
    assert.equal(active.stopped,false);
    audio.context.createGain = createGain;
    audio.transition("next");
    assert.equal(active.state, "not_requested");
    audio.context.state = "suspended";
    const pending = await audio.prepareBgmPlayback(resource);
    const inheritedScene = new AbortController();
    await audio.play(resource, "bgm", pending, () => !inheritedScene.signal.aborted);
    audio.transition(null);
    inheritedScene.abort();
    await audio.unlock();
    assert.deepEqual(calls, ["open","pull","start","close","open","pull","start"]);
    audio.transition(null, true);
    calls.length = 0;
    audio.context.state = "suspended";
    const cancelled = new AbortController();
    const waiting = await audio.prepareBgmPlayback(resource);
    await audio.play(resource, "bgm", waiting, () => !cancelled.signal.aborted);
    cancelled.abort();
    assert.equal((await audio.unlock()).error, "stale_audio");
    assert.deepEqual(calls, ["open","pull","close"]);
  } finally {
    audio.destroy();
  }

  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  t.after(() => previous ? Object.defineProperty(globalThis, "AudioContext", previous) : delete globalThis.AudioContext);
  let contextState = "running";
  let stateChanged;
  let resumeAutomatically;
  let creations = 0;
  let gain;
  Object.defineProperty(globalThis, "AudioContext", {configurable:true, value:class {
    constructor() { creations++; this.state = contextState; this.currentTime = 0; this.destination = {}; }
    addEventListener(name, callback) { if (name === "statechange") stateChanged = callback; }
    createGain() { return gain = {gain:{}, connect(){}, disconnect(){}}; }
    createBuffer(_channels, length) { return {length, getChannelData:() => new Float32Array(length)}; }
    createBufferSource() { return {connect(){}, disconnect(){}, stop(){}, start(){ calls.push("start"); }}; }
    resume() {
      if (this.state === "running") return Promise.resolve();
      return new Promise(resolve => { resumeAutomatically = resolve; });
    }
    close() {}
  }});
  const title = new AudioSystem();
  const notices = [];
  title.onPermissionChange = pending => notices.push(pending);
  try {
    calls.length = 0;
    title.setVolumePercent("bgm", 0);
    const prepared = await title.prepareBgmPlayback(resource, undefined, {initializeContext:true});
    assert.equal(creations,1);
    assert.deepEqual(calls,["open","pull"]);
    assert.equal((await title.play(resource,"bgm",prepared)).state,"playing");
    assert.equal(gain.gain.value,0);
    assert.deepEqual(calls,["open","pull","start"]);
    assert.ok(!notices.includes(true));
  } finally { title.destroy(); }

  contextState = "suspended";
  const waitingTitle = new AudioSystem();
  waitingTitle.onPermissionChange = pending => notices.push(pending);
  try {
    calls.length = notices.length = 0;
    const prepared = await waitingTitle.prepareBgmPlayback(resource, undefined, {initializeContext:true});
    const result = await waitingTitle.play(resource,"bgm",prepared);
    assert.equal(result.state,"permission_pending");
    assert.equal(notices.at(-1),true);
    waitingTitle.requestInitialBgmPlayback();
    waitingTitle.context.state = "running";
    stateChanged();
    resumeAutomatically();
    await waitingTitle.unlock();
    assert.equal(notices.at(-1),false);
    assert.deepEqual(calls,["open","pull","start"]);
  } finally { waitingTitle.destroy(); }
});

test("trial audio validates decoded PCM without opening the persistent key cache", async t => {
  t.after(() => setRustCore(core));
  let freed = 0;
  let invalid = false;
  setRustCore({
    HcaStream:class {
      constructor(bytes, key, subkey) {
        assert.deepEqual([...bytes], [1, 2, 3]);
        assert.equal(key, "");
        assert.equal(subkey, 0);
      }
      sample_rate() { return 22_050; }
      channel_count() { return 2; }
      validate_next_pcm() {
        if (invalid) throw "Invalid worker PCM";
      }
      free() { freed++; }
    },
  });
  const source = {bytes:async path => {
    assert.equal(path, "./assets/bgm/title.hca");
    return {bytes:new Uint8Array([1, 2, 3]).buffer, hash:"verified"};
  }};
  const input = {file:"./assets/bgm/title.hca"};
  assert.deepEqual(await verifyTrialAudio(input, source), {hash:"verified", sampleRate:22_050, channels:2});
  invalid = true;
  await assert.rejects(verifyTrialAudio(input, source), /Invalid worker PCM/);
  assert.equal(freed, 2);
});
