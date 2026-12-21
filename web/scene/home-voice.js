import {readOfflineHomeProgress} from "../economy/offline-economy.js";
import {rustCore} from "../shared/rust-core.js";
import {reportError} from "../shared/error-log.js";
import {ok} from "../shared/io.js";

export function installHomeVoice(runtime, view, audio) {
  const core = new (rustCore().HomeVoiceCore)(crypto.getRandomValues(new BigUint64Array(1))[0]);
  let visit;
  let request;
  let playback;

  const stop = () => {
    request?.abort();
    request = undefined;
    playback?.stop();
    playback = undefined;
  };
  const current = state => visit === state && view.current === state.scene && !state.scene.disposed;
  const play = async (state, reference) => {
    stop();
    const controller = new AbortController();
    request = controller;
    const valid = () => current(state) && request === controller && !controller.signal.aborted;
    try {
      const resource = await view.assets.voice(reference, {signal:controller.signal});
      if (!valid()) { resource?.dispose?.(); return; }
      const result = await audio.play(resource,"voice",null,valid);
      if (!valid()) result.playback?.stop();
      else {
        playback = result.playback;
        if (!result.ok && !["permission_pending","stale_audio"].includes(result.error))
          throw new Error(result.error);
      }
    } catch (exception) {
      if (valid()) reportError("HOME_VOICE_FAILED", {
        component:"scene", operation:"play_home_voice", exception,
        detail:{scene:"user/home",voice_reference:reference,
          diagnostic:exception.supportCode === "VOICE_REFERENCE_MISSING" ? "voice_reference_missing" : "voice_decode_failed"},
      });
    }
  };

  runtime.homeLeaderTap = async characterId => {
    const state = visit;
    if (!state || !current(state) || characterId !== state.leader?.character_id) return;
    await play(state, core.tap(characterId));
  };
  const onCommit = view.onCommit;
  view.onCommit = name => {
    onCommit(name);
    stop();
    visit = null;
    if (name !== "user/home") return;
    const state = {scene:view.current, leader:null};
    visit = state;
    void readOfflineHomeProgress(saved => {
      const validated = JSON.parse(rustCore().validate_offline_progress(JSON.stringify(saved)));
      return validated.ok ? ok(saved.leader) : validated;
    }).then(result => {
      if (!current(state)) return;
      if (!result.ok) throw new Error(result.error);
      if (!result.value) return;
      state.leader = result.value;
      // The offline Client has no synchronized AP or Guild Battle status.
      // A positive condition may be supplied by the online controller when available.
      const conditions = runtime.homeVoiceConditions?.() ?? {};
      return play(state, core.enter(state.leader.character_id,
        conditions.guildBattleActive === true, conditions.apFull === true));
    }).catch(exception => {
      if (current(state)) reportError("HOME_VOICE_FAILED", {
        component:"scene", operation:"read_home_leader", exception,
        detail:{scene:"user/home",stage:"read_home_leader"},
      });
    });
  };
  return () => {
    visit = null;
    stop();
    core.free();
  };
}
