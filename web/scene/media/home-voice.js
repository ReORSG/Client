import {readOfflineHomeProgress} from "../../economy/offline-economy.js";
import {rustCore} from "../../shared/rust-core.js";
import {reportError} from "../../shared/error-log.js";
import {assetPolicy, fail, ok} from "../../shared/io.js";
import {readInitialOwnershipCollections} from "../../game-data/character/character-name-collections.js";
import {imageGeometry, transform} from "../../graphics/scene-geometry.js";

function voiceFailureDiagnostic(error) {
  const code = error?.supportCode;
  if (code === "VOICE_REFERENCE_MISSING") return "voice_reference_missing";
  if (code === "VOICE_DICTIONARY_INVALID" || code?.startsWith("ASSET_DICTIONARY_"))
    return "voice_dictionary_unavailable";
  if (error?.name === "NotFoundError" || error?.cause?.name === "NotFoundError") return "voice_asset_missing";
  if (["header_invalid", "key_not_found", "decrypt_failed", "pcm_decode_failed"].includes(code)) return code;
  return "voice_decode_failed";
}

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
          scene_reference:exception.assetPath, diagnostic:voiceFailureDiagnostic(exception)},
      });
    }
  };

  const disposeVisit = () => {
    const state = visit;
    visit = null;
    stop();
    if (!state) return;
    state.assetAbort.abort();
    if (state.image) {
      if (view.dynamic.get("home_leader")?.node.image === state.image) view.dynamic.delete("home_leader");
      view.renderer.release(state.image);
      state.image.close();
    }
  };
  const loadLeaderImage = async (state, preparing = false) => {
    state.imageRead?.cancel();
    const read = view.assets.trackAssetReads(state.assetAbort.signal, state.scene.fileReadQueue, "home_leader");
    state.imageRead = read;
    const {signal} = read;
    let image;
    let filename;
    try {
      const policy = assetPolicy("homeLeaderImage", state.leader.character_id);
      if (!policy.ok) throw new Error(policy.error);
      filename = policy.value.filename;
      image = await view.assets.imageByOriginalName(filename,{signal, required:true});
      if ((preparing ? state.scene.disposed : !current(state)) || signal.aborted) return;
      if (!image) throw Object.assign(new Error("Missing home leader image: " + filename),
        {supportCode:"HOME_LEADER_DICTIONARY_ENTRY_UNAVAILABLE"});
      const node = {image, geometry:imageGeometry(image,{}), matrix:transform(policy.value.placement), interactive:true};
      const previous = state.image;
      const item = {after:"background.main", node};
      if (preparing) {
        view.renderer.prepareImages([image]);
        state.scene.initialDynamic = new Map([["home_leader", item]]);
      } else view.dynamic.set("home_leader", item);
      state.image = image;
      image = null;
      if (previous) {
        view.renderer.release(previous);
        previous.close();
      }
      if (!preparing) view.refresh();
    } catch (exception) {
      if ((preparing ? !state.scene.disposed : current(state)) && !signal.aborted) reportError("HOME_LEADER_IMAGE_FAILED", {
        component:"scene", operation:"prepare_home_leader_image", exception,
        detail:{scene:"user/home", id:state.leader.character_id, dependency_reference:filename,
          count:exception.logContext?.count,
          scene_reference:exception.assetPath ?? read.paths.values().next().value,
          diagnostic:exception.supportCode ?? exception.reason ?? exception.name},
      });
      if (preparing && !signal.aborted) throw exception;
    } finally {
      read.finish();
      image?.close();
    }
  };
  const refreshLeaderImage = ({detail}) => {
    const state = visit;
    if (state && current(state) && detail.reason === "import_committed" &&
        state.imageRead?.paths.has(detail.path)) void loadLeaderImage(state);
  };
  view.assets.assetEvents.addEventListener("asset_invalidated", refreshLeaderImage);
  const loadLeaderVoice = async state => {
    const signal = state.assetAbort.signal;
    try {
      const id = state.leader.character_id;
      const collections = await readInitialOwnershipCollections(view.assets,[id],{signal});
      if (!current(state) || signal.aborted) return null;
      const policy = assetPolicy("homeLeaderVoiceNumber", collections[id]);
      if (!policy.ok) throw new Error(policy.error);
      // Positive AP and Guild Battle conditions require synchronized state.
      const conditions = runtime.homeVoiceConditions?.() ?? {};
      void play(state, core.enter(policy.value,
        conditions.guildBattleActive === true, conditions.apFull === true));
      return policy.value;
    } catch (exception) {
      if (current(state) && !signal.aborted) reportError("HOME_VOICE_FAILED", {
        component:"scene", operation:"read_home_leader_voice_number", exception,
        detail:{scene:"user/home",stage:"read_home_leader_collection"},
      });
      return null;
    }
  };
  runtime.homeLeaderTap = () => {
    const state = visit;
    if (!state?.image || !current(state)) return fail("Home leader image is unavailable");
    void state.voiceReady.then(number => {
      if (number !== null && current(state)) void play(state, core.tap(number));
    });
    return ok(null);
  };
  const readLeader = () => readOfflineHomeProgress(saved => {
    const validated = JSON.parse(rustCore().validate_offline_progress(JSON.stringify(saved)));
    return validated.ok ? ok(saved.leader) : validated;
  });
  view.prepareHomeLeader = async scene => {
    const state = {scene, leader:null, assetAbort:new AbortController()};
    scene.homeLeaderPreparation = state;
    scene.disposeInitialDynamic = () => {
      state.assetAbort.abort();
      if (state.image) {
        view.renderer.release(state.image);
        state.image.close();
        state.image = null;
      }
    };
    const cancel = () => state.assetAbort.abort(scene.signal.reason);
    scene.signal?.addEventListener("abort", cancel, {once:true});
    try {
      const result = await readLeader();
      scene.signal?.throwIfAborted();
      if (!result.ok) throw new Error(result.error);
      if (scene.disposed || !result.value) return;
      state.leader = result.value;
      await loadLeaderImage(state, true);
    } finally { scene.signal?.removeEventListener("abort", cancel); }
  };
  const onCommit = view.onCommit;
  view.onCommit = name => {
    onCommit(name);
    disposeVisit();
    if (name !== "user/home") return;
    const prepared = view.current.homeLeaderPreparation;
    if (prepared) {
      view.current.homeLeaderPreparation = null;
      view.current.disposeInitialDynamic = null;
      visit = prepared;
      if (prepared.leader) prepared.voiceReady = loadLeaderVoice(prepared);
      return;
    }
    const state = {scene:view.current, leader:null, assetAbort:new AbortController()};
    visit = state;
    void readLeader().then(result => {
      if (!current(state)) return;
      if (!result.ok) throw new Error(result.error);
      if (!result.value) return;
      state.leader = result.value;
      state.voiceReady = loadLeaderVoice(state);
      void loadLeaderImage(state);
    }).catch(exception => {
      if (current(state)) reportError("HOME_VOICE_FAILED", {
        component:"scene", operation:"read_home_leader", exception,
        detail:{scene:"user/home",stage:"read_home_leader"},
      });
    });
  };
  return () => {
    view.assets.assetEvents.removeEventListener("asset_invalidated", refreshLeaderImage);
    disposeVisit();
    core.free();
  };
}
