import {rustCore} from "../shared/rust-core.js";
import {prepareDecodedAudio, validatePcm} from "./decoded-audio.js";
import {beginPcmRefill, trackPcmStream} from "./pcm-priority.js";

export {HcaWorker} from "./decode-worker-client.js";

const REFILL_POLL_MS = 25;
const IDLE_POLL_MS = 50;

export class AudioSystem {
  #core = new (rustCore().AudioMixerCore)();
  #foregroundChange = Promise.resolve();
  #foreground = true;
  #effectBuffers = new Map();
  #policy(method, ...args) {
    const result=JSON.parse(this.#core.call(method,JSON.stringify(args)));
    if(!result.ok)throw new Error(result.error);
    return result.value;
  }
  constructor(onError=()=>{}) {
    this.context=null;this.onError=onError;this.playbacks=new Set();this.bgm=null;this.pendingBgm=null;
  }
  async prepare(data,assets) {
    data.signal?.throwIfAborted();
    return assets.decodeForUse(data.file, data.useKind, data.signal, async ({bytes, hash, assetPath, isCurrentAsset}) => {
      const options = {persistKey:data.persistKey, signal:data.signal};
      const filename = data.file.split("/").at(-1);
      const decoded = await (data.cacheEffect && data.useKind === "se"
        ? this.#prepareEffect(bytes, hash, filename, options)
        : this.prepareBytes(bytes, hash, filename, "hca", options)).catch(error => {
          const exception = error instanceof Error ? error : new Error(String(error));
          throw Object.assign(exception, {assetPath, logContext:{stage:"prepare_audio", data_type:data.useKind,
            actual_sha256:hash, actual_size:bytes.byteLength, diagnostic:exception.supportCode}});
        });
      return {...decoded, assetPath, isCurrentAsset, shareableSceneBgm:data.useKind === "bgm"};
    }, resource => resource.dispose());
  }
  async prepareBytes(bytes, hash, filename, codec = "hca", options) {
    return prepareDecodedAudio(bytes, hash, filename, codec, options);
  }
  async #prepareEffect(bytes, hash, filename, options) {
    let entry = this.#effectBuffers.get(hash);
    if (!entry) {
      const decoded = await this.prepareBytes(bytes, hash, filename, "hca", {...options,
        cachePcm:(samples, rate) => {
          if (!this.#core) throw new Error("Audio system closed");
          return pcmBuffer(this.#ensureContext(), samples, rate);
        }});
      options.signal?.throwIfAborted();
      if (!this.#core) throw new Error("Audio system closed");
      // An overlapping Scene preparation may already have published the same verified content.
      entry = this.#effectBuffers.get(hash);
      if (!entry) {
        entry = {decoded, references:0};
        this.#effectBuffers.set(hash, entry);
      }
    }
    entry.references++;
    let released = false;
    return {...entry.decoded, dispose:() => {
      if (released) return;
      released = true;
      if (--entry.references === 0 && this.#effectBuffers.get(hash) === entry) this.#effectBuffers.delete(hash);
    }};
  }
  #ensureContext() {
    if (!this.context) {
      const context = this.context = new AudioContext();
      context.addEventListener?.("statechange", () => {
        if (!this.#core || this.context !== context || !this.#foreground) return;
        this.#discardStalePlayback();
        this.#updatePermissionNotice();
        if (context.state === "running") this.#startPendingBgm(context).catch(error => {
          this.onError(error.message, error.supportCode ?? "audio_output_failed");
        });
      });
    }
    return this.context;
  }
  #updatePermissionNotice() {
    this.onPermissionChange?.(this.#foreground && this.context?.state !== "running" &&
      Boolean(this.pendingBgm || this.bgm?.started));
  }
  async #startPendingBgm(context) {
    if (!this.#core || !this.#foreground || this.context !== context || context.state !== "running") return;
    const discardedPending = this.#discardStalePlayback();
    this.#updatePermissionNotice();
    if (!this.pendingBgm) return discardedPending
      ? {ok:false,error:"stale_audio",state:"not_requested"} : undefined;
    const {resource, prepared, isCurrent} = this.pendingBgm;
    // Consume the current request before starting playback; resume and statechange can race.
    this.pendingBgm = null;
    this.#policy("clearPending");
    return this.play(resource, "bgm", prepared, isCurrent);
  }
  unlock() {
    if (!this.#foreground || !this.#core) return Promise.resolve();
    const context = this.#ensureContext();
    const discardedPending = this.#discardStalePlayback();
    this.#updatePermissionNotice();
    return context.resume().then(async () => {
      const resumed = await this.#startPendingBgm(context);
      return resumed ?? (discardedPending ? {ok:false,error:"stale_audio",state:"not_requested"} : undefined);
    }, error => {
      if (error.name !== "NotAllowedError") throw error;
      this.#updatePermissionNotice();
      return {ok:false,error:"permission_pending",state:"permission_pending"};
    });
  }
  requestInitialBgmPlayback() {
    const context = this.context;
    const pending = this.pendingBgm;
    if (!context || !this.#foreground || !pending || pending.autoplayRequested) return;
    pending.autoplayRequested = true;
    // The browser may leave this Promise pending until a user gesture. Scene commit never awaits it.
    const resume = context.state === "running" ? Promise.resolve() : context.resume();
    void resume.then(() => {
      if (this.pendingBgm === pending) return this.#startPendingBgm(context);
    }, error => {
      if (!this.#core || this.context !== context || this.pendingBgm !== pending) return;
      if (error.name === "NotAllowedError") this.#updatePermissionNotice();
      else {
        this.#discardPendingBgm();
        this.#policy("clearPending");
        this.#updatePermissionNotice();
        this.onError(error.message, error.supportCode ?? "audio_output_failed");
      }
    }).catch(error => {
      if (this.#core && this.context === context) this.onError(error.message, error.supportCode ?? "audio_output_failed");
    });
  }
  setForeground(value) {
    this.#foreground = value;
    const context = this.context;
    const change = this.#foregroundChange.catch(() => {}).then(async () => {
      if (!this.#core || !context || this.context !== context || context.state === "closed" ||
          this.#foregroundChange !== change) return;
      if (!value && context.state === "running") {
        await context.suspend();
        this.backgroundPaused = true;
      } else if (value) {
        this.#discardStalePlayback();
        // Web Audio retains the scheduled buffers and clock while suspended or interrupted.
        // Resume the same BGM even when the OS interrupted it before the page was hidden.
        if (this.backgroundPaused || (context.state !== "running" && this.bgm?.started)) {
          try { await context.resume(); }
          catch (error) {
            if (this.#foreground && this.context === context) this.onPermissionChange?.(true);
            throw error;
          }
          this.backgroundPaused = context.state !== "running";
          if (this.#foreground && this.context === context) this.#updatePermissionNotice();
        }
        await this.#startPendingBgm(context);
      }
    });
    this.#foregroundChange = change;
    return change;
  }
  setVolume(kind,value){const volume=this.#policy("volume",kind,value);for(const p of this.playbacks)if(p.kind===kind)p.gain.gain.value=volume;}
  setVolumePercent(kind, percent) {
    const volume = this.#policy("volumePercent", kind, percent);
    for (const playback of this.playbacks) if (playback.kind === kind) playback.gain.gain.value = volume;
  }
  transition(nextBgm = null, silence = false) {
    for (const id of this.#policy("transition", nextBgm, silence))
      [...this.playbacks].find(playback => playback.id === id)?.stop();
    if (silence || nextBgm !== null && this.pendingBgm?.resource.hash !== nextBgm)
      this.#discardPendingBgm();
    if (!silence && nextBgm === null) this.retainBgm();
    this.#updatePermissionNotice();
  }
  retainBgm() {
    // A committed Scene may inherit a track without registering the same audio name.
    // Continue checking the verified content even after the originating Scene is disposed.
    if (this.bgm) this.bgm.isCurrent = this.bgm.assetCurrent;
    if (this.pendingBgm) {
      const pending = this.pendingBgm;
      pending.isCurrent = () => pending.resource.isCurrentAsset?.() ?? true;
    }
  }
  #discardPendingBgm() {
    const pending = this.pendingBgm;
    this.pendingBgm = null;
    pending?.prepared?.dispose();
  }
  #discardStalePlayback() {
    for (const playback of this.playbacks) {
      if (!playback.isCurrent()) playback.stop();
    }
    if (this.pendingBgm && !this.pendingBgm.isCurrent()) {
      this.#discardPendingBgm();
      this.#policy("clearPending");
      return true;
    }
    return false;
  }
  async prepareBgmPlayback(resource, signal, {initializeContext = false} = {}) {
    signal?.throwIfAborted();
    if (this.bgm?.hash === resource.hash || this.pendingBgm?.resource.hash === resource.hash) return null;
    const worker = await resource.open(signal);
    let node, gain;
    try {
      const first = await worker.request("pull", {}, [], signal);
      validatePcm(first.pcm, resource.sampleRate);
      if (first.eof) await worker.request("reset", {}, [], signal);
      signal?.throwIfAborted();
      if (initializeContext) this.#ensureContext();
      if (this.context) {
        node = pcmNode(this.context, first.pcm, resource.sampleRate);
        gain = this.context.createGain();
        // A prepared gain has no input until playback starts, so connecting it keeps the old BGM intact.
        gain.connect(this.context.destination);
      }
      return {worker, first: first.pcm, node, gain, dispose() {
        node?.disconnect();
        gain?.disconnect();
        worker.close();
      }};
    } catch (error) {
      node?.disconnect();
      gain?.disconnect();
      worker.close();
      throw error;
    }
  }
  async play(resource,kind,prepared = null,isCurrent = () => true) {
    const sceneCurrent = isCurrent;
    const assetCurrent = () => resource.isCurrentAsset?.() ?? true;
    isCurrent = () => sceneCurrent() && assetCurrent();
    if (!isCurrent()) {
      prepared?.dispose();
      return {ok:false,error:"stale_audio",state:"not_requested"};
    }
    const decision=this.#policy("begin",kind,resource.hash,this.#foreground&&this.context?.state==="running");
    if (decision.duplicate) {
      if (kind === "bgm" && this.pendingBgm?.resource.hash === resource.hash) {
        // The prepared PCM matches the hash, but permission resumes against the new Scene's asset.
        this.pendingBgm.resource = resource;
        this.pendingBgm.isCurrent = isCurrent;
      } else if (kind === "bgm" && this.bgm?.hash === resource.hash) {
        this.bgm.assetPath = resource.assetPath;
        this.bgm.assetCurrent = assetCurrent;
        this.bgm.isCurrent = isCurrent;
      }
      prepared?.dispose();
      return {ok:true,state:this.bgm?.state ?? "permission_pending"};
    }
    if(decision.stop!==null&&decision.stop!==undefined)[...this.playbacks].find(p=>p.id===decision.stop)?.stop();
    if (kind === "bgm") {
      this.bgm = null;
      this.#discardPendingBgm();
      if (decision.pending) this.pendingBgm = {resource, prepared, isCurrent};
    }
    if (decision.permission_pending) {
      this.#updatePermissionNotice();
      if (!decision.pending) prepared?.dispose();
      return {ok:false,error:"permission_pending",state:"permission_pending"};
    }
    if(decision.dropped)return {ok:true,dropped:true,state:"not_requested"};
    const context=this.context;let gain;
    try {
      gain = prepared?.gain ?? context.createGain();
      gain.gain.value = decision.volume;
      if (!prepared?.gain) gain.connect(context.destination);
    }
    catch(error){prepared?.dispose();this.#policy("stop",decision.id);gain?.disconnect();throw error;}
    const playback={id:decision.id,kind,hash:resource.hash,assetPath:resource.assetPath,gain,nodes:new Set(),stopped:false,started:false,worker:null,timer:null,clock:null,
      cancellation:new AbortController(),
      isCurrent, assetCurrent,
      state:prepared ? "ready" : "preparing",
      stop: () => this.#stopPlayback(playback, gain)};
    this.playbacks.add(playback);if(kind==="bgm")this.bgm=playback;
    try {
      if (kind === "se" && resource.buffers) return this.#playCachedEffect(context, gain, playback, resource);
      playback.worker=prepared?.worker ?? await resource.open(playback.cancellation.signal);
      if (playback.stopped || !playback.isCurrent() || !this.#policy("current",playback.id,decision.epoch)) {
        if (playback.stopped) playback.worker.close();
        else playback.stop();
        return {ok:false,error:"stale_audio",state:"not_requested"};
      }
      playback.clock = new (rustCore().AudioClock)(context.currentTime);
      if (kind !== "se") playback.releasePcmStream = trackPcmStream();
      if (prepared) {
        const node = prepared.node ?? pcmNode(context, prepared.first, resource.sampleRate);
        schedulePcm(context, gain, playback, node, resource.sampleRate);
        playback.started = true;
      }
      await this.#pumpPlayback(context, gain, playback, resource, kind, () => playback.isCurrent());
      if (playback.state === "failed") return {ok:false,error:playback.failureCode,state:playback.state};
      if (playback.stopped && playback.state !== "ended")
        return {ok:false,error:"stale_audio",state:"not_requested"};
      return {ok:true,playback,state:playback.state};
    } catch (error) {
      const stale = playback.stopped || (!playback.started && !playback.isCurrent());
      playback.stop();
      if (stale) return {ok:false,error:"stale_audio",state:"not_requested"};
      throw error;
    }
  }
  #playCachedEffect(context, gain, playback, resource) {
    if (!this.#policy("effectReady", playback.id)) {
      playback.stop();
      return {ok:false,error:"stale_audio",state:"not_requested"};
    }
    playback.clock = new (rustCore().AudioClock)(context.currentTime);
    for (const buffer of resource.buffers) {
      const node = context.createBufferSource();
      node.buffer = buffer;
      schedulePcm(context, gain, playback, node, resource.sampleRate, () => {
        if (!playback.nodes.size) {
          playback.state = "ended";
          playback.stop();
        }
      });
    }
    playback.started = true;
    return {ok:true,playback,state:playback.state};
  }
  invalidateAsset({path, old_hash}) {
    if (!this.#core) return;
    if (this.pendingBgm?.resource.assetPath === path && this.pendingBgm.resource.hash === old_hash) {
      this.#discardPendingBgm();
      this.#policy("clearPending");
    }
    for (const playback of this.playbacks) {
      if (playback.assetPath === path && playback.hash === old_hash) playback.stop();
    }
    this.#updatePermissionNotice();
  }
  #pumpPlayback(context, gain, playback, resource, kind, isCurrent) {
    let eof = false;
    const pump = async () => {
      if (playback.stopped) return;
      if (!playback.started && !isCurrent()) { playback.stop(); return; }
      try {
        if (context.state !== "running") {
          playback.timer = setTimeout(pump, IDLE_POLL_MS);
          return;
        }
        if (eof) {
          if (!playback.nodes.size) {
            playback.state = "ended";
            playback.stop();
          }
          else playback.timer = setTimeout(pump, IDLE_POLL_MS);
          return;
        }
        // Refill below 250 ms; each worker pull supplies at most ~500 ms plus one codec frame.
        if (playback.clock.refill(context.currentTime)) {
          const finishRefill = kind !== "se" ? beginPcmRefill() : null;
          try {
            const part = await playback.worker.request("pull", {}, [], playback.cancellation.signal);
            if (playback.stopped) return;
            if (!playback.started && !isCurrent()) { playback.stop(); return; }
            if (!(part.pcm instanceof Float32Array) || typeof resource.sampleRate !== "number")
              throw new Error("Invalid worker PCM");
            if (part.pcm.length) {
              if (kind === "se" && !playback.started && !this.#policy("effectReady", playback.id)) {
                playback.stop();
                return;
              }
              const node = pcmNode(context, part.pcm, resource.sampleRate);
              schedulePcm(context, gain, playback, node, resource.sampleRate);
              playback.started = true;
            } else validatePcm(part.pcm, resource.sampleRate);
            if (part.eof) {
              if (kind === "bgm") await playback.worker.request("reset", {}, [], playback.cancellation.signal);
              else eof = true;
            }
          } finally { finishRefill?.(); }
        }
        if (!playback.stopped) playback.timer = setTimeout(pump, REFILL_POLL_MS);
      } catch (error) {
        if (!playback.stopped && (playback.started || isCurrent())) {
          playback.state = "failed";
          playback.failureCode = error.supportCode ?? "audio_output_failed";
          this.onError(error.message, playback.failureCode, {exception:error, path:playback.assetPath,
            logContext:{stage:"play_audio", data_type:kind, diagnostic:playback.failureCode, actual_sha256:playback.hash}});
        }
        playback.stop();
      }
    };
    return pump();
  }
  #stopPlayback(playback, gain) {
    if (playback.stopped) return;
    playback.stopped = true;
    playback.cancellation.abort();
    playback.releasePcmStream?.();
    if (playback.state !== "failed" && playback.state !== "ended") playback.state = "not_requested";
    this.#policy("stop", playback.id);
    playback.clock?.free();
    playback.clock = null;
    clearTimeout(playback.timer);
    playback.worker?.close();
    for (const node of playback.nodes) {
      node.onended = null;
      try { node.stop(); } catch {}
      node.disconnect();
    }
    gain.disconnect();
    this.playbacks.delete(playback);
    if (this.bgm === playback) this.bgm = null;
  }
  destroy(){if(!this.#core)return;this.#discardPendingBgm();this.#policy("clearPending");for(const p of [...this.playbacks])p.stop();this.#effectBuffers.clear();this.context?.close();this.#core.free();this.#core=null;}
}
function pcmBuffer(context, samples, rate) {
  let pcm;
  try { pcm = new (rustCore().StereoPcm)(samples, rate); }
  catch (error) { throw typeof error === "string" ? new Error(error) : error; }
  try {
    const buffer = context.createBuffer(2, pcm.frames(), rate);
    for (let channel = 0; channel < 2; channel++) {
      pcm.copy_channel(channel, buffer.getChannelData(channel));
    }
    return buffer;
  } finally {
    pcm.free();
  }
}
function pcmNode(context, samples, rate) {
  const node = context.createBufferSource();
  node.buffer = pcmBuffer(context, samples, rate);
  return node;
}
function schedulePcm(context, gain, playback, node, rate, onEnded) {
  playback.nodes.add(node);
  node.connect(gain);
  node.onended = () => {
    playback.nodes.delete(node);
    node.disconnect();
    onEnded?.();
  };
  const start = playback.clock.schedule(context.currentTime, node.buffer.length, rate);
  playback.startedAt = playback.clock.started();
  node.start(start);
  playback.state = "playing";
}
