// Browser/renderer connection only. Selection, suppression and presentation timers live in Rust.
export class QuestVoiceController {
  #preparedVoices = null;
  #voiceDecode = null;
  setPreparedVoices(voices) { this.#preparedVoices = voices; }
  constructor(presentation,audio,assets,onEvent=()=>{},onError=()=>{},soundEffects=new Map()) {
    this.presentation=presentation;this.audio=audio;this.assets=assets;this.onEvent=onEvent;this.onError=onError;
    this.epoch=0;this.serial=0;this.pending=0;this.voice=null;this.closed=false;
    this.waveGeneration=0;
    this.foreground=true;this.resumeWaiters=new Set();
    this.soundEffects=new Map(soundEffects);
  }
  call(method,...args){const result=this.presentation.voiceEvent(method,...args);if(!result.ok)throw new Error(result.error);return result.value;}
  initializeAction(id,valid,queue){return this.call("initializeAction",id,valid,queue);}
  run(id,request,input) {
    const result=this.presentation.run(id,request,input);
    if(result.ok&&result.value.started)void this.soundEffect(result.value.se);
    return result;
  }
  recordAttack(input){return this.call("recordAttack",input);}
  async normalAttack(id,request,input,showRange) {
    const epoch=this.epoch;
    const wave=this.waveGeneration;
    const zoom=this.presentation.attackZoom(input);if(!zoom.ok)throw new Error(zoom.error);
    await showRange();
    const current = () => !this.closed && epoch === this.epoch && wave === this.waveGeneration;
    await this.#waitForForeground(current);
    if (!current()) return;
    const voice=this.presentation.normalAttackVoice(id,request,input);if(!voice.ok)throw new Error(voice.error);
    this.request(voice.value);
  }
  death(id,request,input){this.request(this.call("deathVoice",id,request,input));}
  conversation(id,request,input,start){this.stop();this.request(this.call("conversationVoice",id,request,input,start));}
  beginTalk(kind,speaker){this.call("beginTalk",kind,speaker);this.drain();}
  clearSpeaker(tutorial,players){return this.call("clearSpeaker",tutorial,players);}
  direct(name){this.request(this.call("directVoice",name));}
  cutin(id,request,input,display) {
    const plan=this.call("beginCutin",id,request,input);if(!plan)return null;
    const epoch=this.epoch;
    const wave=this.waveGeneration;
    const completed=display.open(plan);
    try{this.request(this.call("cutinVoice",plan.id));}catch(error){this.onError(error.message);}
    void this.soundEffect(plan.se);
    return Promise.resolve(completed).then(async () => {
      const current = () => !this.closed && epoch === this.epoch && wave === this.waveGeneration;
      await this.#waitForForeground(current);
      if (!current()) return {ready:false};
      return this.call("finishCutin",plan.id);
    });
  }
  async soundEffect(number) {
    const reference=this.soundEffects.get(number);
    if(!reference||this.closed||!this.foreground)return;
    const epoch=this.epoch;
    const wave=this.waveGeneration;
    const sameScene = () => !this.closed && epoch === this.epoch;
    const current = () => sameScene() && this.foreground && wave === this.waveGeneration;
    try {
      const resource=await this.assets.soundEffect(reference);
      if(!resource||!current())return;
      const result=await this.audio.play(resource,"se",null,current);
      if(!sameScene() || (!current() && !result.playback?.started))result.playback?.stop();
      else if(!result.ok&&result.error!=="permission_pending"&&result.error!=="stale_audio")
        this.onError(result.error,result.error==="audio_output_failed"?result.error:undefined);
    } catch(error) {
      if(!this.closed&&epoch===this.epoch&&wave===this.waveGeneration)this.onError(error.message,error.supportCode);
    }
  }
  request(voice) {
    if(!voice||this.closed)return;
    const epoch=this.epoch,serial=++this.serial;
    const wave=this.waveGeneration;
    this.resume();
    this.voice?.stop();this.voice=null;this.pending=serial;
    this.#cancelVoiceDecode();
    const reference = voice.reference ?? voice.explicitName;
    const borrowed = this.#preparedVoices?.has(reference) === true;
    const decode = borrowed ? null : new AbortController();
    this.#voiceDecode = decode;
    const ready = borrowed ? Promise.resolve(this.#preparedVoices.get(reference))
      : this.assets.voice(reference, {signal:decode.signal});
    void ready.then(async resource=>{
      if (!resource || resource.isCurrentAsset?.() === false) return;
      const sameRequest = () => !this.closed && epoch === this.epoch && serial === this.serial;
      const resourceCurrent = () => resource.isCurrentAsset?.() !== false;
      const current = () => sameRequest() && wave === this.waveGeneration && resourceCurrent();
      await this.#waitForForeground(current);
      if (!current()) return;
      const result=await this.audio.play(resource,"voice",null,current);
      if(!sameRequest() || !resourceCurrent() || (!current() && !result.playback?.started)){
        result.playback?.stop();return;
      }
      this.voice=result.playback??null;
      if(!result.ok&&result.error!=="permission_pending"&&result.error!=="stale_audio")
        this.onError(result.error,result.error==="audio_output_failed"?result.error:undefined);
    }).catch(error=>{
      if(!decode?.signal.aborted&&!this.closed&&epoch===this.epoch&&serial===this.serial&&wave===this.waveGeneration)
        this.onError(error.message,error.supportCode);
    }).finally(()=>{
      if (this.#voiceDecode === decode) this.#voiceDecode = null;
      if(this.pending===serial)this.pending=0;
    });
  }
  tick(now, discardEvents = false) {
    if(this.closed)return;
    const playing = this.pending ? 1 : (this.voice && !this.voice.stopped ? 2 : 0);
    const events = this.call("tickVoice", now, playing, Boolean(discardEvents));
    if (!discardEvents) this.drain(events);
  }
  drain(events = this.call("voiceEvents")) {
    for (const event of events) {
      this.onEvent(event);
      if (event.kind === "showConversation") this.stop();
      if (event.voice) this.request(event.voice);
    }
  }
  skip(){this.call("skipTalk");}
  async #waitForForeground(current) {
    while (!this.foreground && current()) await new Promise(resolve => this.resumeWaiters.add(resolve));
  }
  setForeground(value){this.foreground=value;if(value)this.resume();}
  resume(){for(const resolve of this.resumeWaiters)resolve();this.resumeWaiters.clear();}
  #cancelVoiceDecode() {
    this.#voiceDecode?.abort();
    this.#voiceDecode = null;
  }
  retireWave() { this.waveGeneration++; this.pending=0; this.#cancelVoiceDecode(); this.resume(); }
  stop(){this.epoch++;this.serial++;this.pending=0;this.#cancelVoiceDecode();this.voice?.stop();this.voice=null;this.resume();}
  destroy(){this.stop();this.closed=true;}
}
