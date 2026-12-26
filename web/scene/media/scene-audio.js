import {fail, ok} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";

function audioFailure(state, reference, error, stage = "prepare_audio") {
  const kind = reference.split(".")[0];
  return {exception:error, scene:state.scene.scene, reference,
    path:error.assetPath ?? state.scene.assets[kind]?.[reference.slice(kind.length + 1)]?.file,
    logContext:{stage, data_type:kind, diagnostic:error.supportCode, ...error.logContext}};
}

export async function prepareSceneBgm(state, reference, required, audio, signal) {
  state.bgmReference = reference;
  state.selectedBgmReference = reference;
  state.selectedBgm = await state.audio.get(reference);
  signal?.throwIfAborted();
  if (state.disposed) return fail("Scene BGM preparation expired");
  state.bgmError = state.audioErrors?.get(reference);
  if (state.selectedBgm) {
    try {
      const prepared = await audio?.prepareBgmPlayback?.(state.selectedBgm, signal,
        {initializeContext:state.scene.scene === "title"});
      if (state.disposed || signal?.aborted) {
        prepared?.dispose();
        return fail("Scene BGM preparation expired");
      }
      state.preparedBgm = prepared;
    } catch (error) {
      signal?.throwIfAborted();
      if (required) return {...fail(reference + ": " + error.message),
        ...audioFailure(state, reference, error), code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
      state.selectedBgm = null;
      state.bgmError = error;
    }
  }
  return ok(null);
}

export function activateSceneAudio(view, state, pendingEffects) {
  view.audio?.transition(state.selectedBgm?.hash ?? null, Boolean(state.bgmError));
  if (state.selectedBgm) {
    const prepared = state.preparedBgm;
    state.preparedBgm = null;
    const reference = state.bgmReference;
    const pending = state.audio.get(reference);
    const isCurrent = () => view.current === state && !state.disposed &&
      state.bgmReference === reference && state.audio.get(reference) === pending;
    view.audio?.play(state.selectedBgm, "bgm", prepared, isCurrent).then(result => {
      if (isCurrent() && state.scene.scene === "title" && result.state === "permission_pending")
        view.audio?.requestInitialBgmPlayback?.();
    }).catch(error => {
      if (isCurrent()) view.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED",
        audioFailure(state, reference, error, "play_audio"));
    });
  } else if (state.bgmError) {
    view.onError(state.bgmError.message, state.bgmError.supportCode ?? "AUDIO_PLAYBACK_FAILED",
      audioFailure(state, state.bgmReference, state.bgmError));
  }
  for (const reference of pendingEffects) view.playAudio(state, reference, "se");
}

export async function switchSceneBgm(view, name, signal) {
  const state = view.current;
  if (!state || state.disposed || typeof name !== "string" || signal?.aborted)
    return fail("Scene BGM request is unavailable");
  const selected = view.selectBgm(state.scene, name);
  if (!selected.ok) return selected;
  view.audio?.retainBgm?.();
  state.bgmRequest?.abort();
  const request = state.bgmRequest = new AbortController();
  const cancel = () => request.abort(signal.reason);
  signal?.addEventListener("abort", cancel, {once:true});
  state.pendingBgmReference = selected.value;
  let pending;
  const isCurrent = () => view.current === state && !state.disposed &&
    state.bgmRequest === request && !request.signal.aborted && !signal?.aborted &&
    state.audio.get(selected.value) === pending;
  try {
    pending = prepareSceneAudio(state, selected.value);
    const resource = await pending;
    if (!isCurrent()) return fail("Scene BGM request is stale");
    if (!resource) {
      const error = state.audioErrors?.get(selected.value);
      if (error) return {...fail(error.message), ...audioFailure(state, selected.value, error), code:error.supportCode};
      return fail("Scene BGM is unavailable");
    }
    const prepared = await view.audio?.prepareBgmPlayback?.(resource, request.signal);
    if (!isCurrent()) {
      prepared?.dispose();
      return fail("Scene BGM request is stale");
    }
    const playing = await view.audio?.play(resource, "bgm", prepared, isCurrent) ?? ok(null);
    if (!isCurrent()) return fail("Scene BGM request is stale");
    if (playing.ok || playing.error === "permission_pending") state.bgmReference = selected.value;
    return playing;
  } catch (error) {
    return isCurrent() ? {...fail(error.message ?? error), ...audioFailure(state, selected.value, error), code:error.supportCode}
      : fail("Scene BGM request is stale");
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (state.bgmRequest === request) state.pendingBgmReference = null;
  }
}

export function playSceneAudio(view, state, reference, kind) {
  const pending = prepareSceneAudio(state, reference);
  const isCurrent = () => (view.isLayerCurrent?.(state) ?? view.current === state) && !state.disposed && state.audio.get(reference) === pending;
  return pending?.then(resource => {
    if (!isCurrent()) return;
    if (resource) return view.audio?.play(resource, kind, null, isCurrent);
    const error = state.audioErrors?.get(reference);
    if (error && error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError") {
      reportError(error.supportCode ?? "SCENE_AUDIO_PREPARATION_FAILED", {
        component:"scene", operation:"prepare_audio", exception:error, occurrence:error,
        detail:{...audioFailure(state, reference, error).logContext, scene:state.scene.scene, reference,
          path:error.assetPath ?? state.scene.assets[kind]?.[reference.slice(kind.length + 1)]?.file,
          diagnostic:error.supportCode ?? "scene_audio_preparation_failed"},
      });
    }
  }).catch(error => {
    if (isCurrent()) view.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED",
      audioFailure(state, reference, error, "play_audio"));
  });
}

export function prepareSceneAudio(state, reference, {retry = false, schedule = state.fileReadQueue, previous} = {}) {
  if (state.disposed) return;
  if (retry && state.audioErrors?.has(reference)) invalidateSceneAudioReference(state, reference);
  if (state.audio.has(reference)) return state.audio.get(reference);
  const dot = reference.indexOf(".");
  const kind = reference.slice(0, dot);
  if (kind !== "bgm" && kind !== "se") return;
  const data = state.scene.assets[kind]?.[reference.slice(dot + 1)];
  if (!data) return;
  state.audioReads ??= new Map();
  const reads = state.assets.trackAssetReads?.(state.signal, schedule, reference);
  if (reads) state.audioReads.set(reference, reads);
  const signal = reads?.signal ?? state.signal;
  const current = () => !state.disposed && !signal?.aborted && state.audio.get(reference) === pending;
  const pending = Promise.resolve().then(() => {
    const selected = previous?.selectedBgm;
    const previousReference = previous?.bgmReference;
    if (current() && kind === "bgm" && previous?.assets === state.assets && !previous.disposed &&
        previousReference === previous.selectedBgmReference && selected?.shareableSceneBgm &&
        selected.isCurrentAsset?.() && previous.scene.assets.bgm?.[previousReference.slice(dot + 1)]?.file === data.file) {
      const previousRead = previous.audioReads?.get(previousReference);
      for (const path of previousRead?.paths ?? []) reads?.paths.add(path);
      for (const path of previousRead?.completed ?? []) reads?.completed.add(path);
      return selected;
    }
    if (current()) return state.assets.audio({...data, useKind:kind, signal, cacheEffect:kind === "se",
      ...(state.signal && {persistKey:false})});
  }).then(resource => {
    if (!current()) {
      resource?.dispose?.();
      return;
    }
    if (!resource) throw new Error("Scene audio resource is unavailable");
    state.ready.add(reference);
    return resource;
  }).catch(error => {
    if (!current()) return;
    state.audioErrors ??= new Map();
    state.audioErrors.set(reference, error);
  }).finally(() => reads?.finish());
  state.audio.set(reference, pending);
  return pending;
}

export function invalidateSceneAudio(state, paths, onlyReference) {
  const invalidated = [];
  for (const [reference, reads] of state.audioReads ?? []) {
    if (onlyReference !== undefined && reference !== onlyReference) continue;
    if (![...reads.paths].some(path => paths.has(path))) continue;
    invalidateSceneAudioReference(state, reference);
    invalidated.push(reference);
  }
  return invalidated;
}

export function invalidateSceneAudioReference(state, reference) {
  state.audioReads?.get(reference)?.cancel();
  state.audioReads?.delete(reference);
  state.audio.get(reference)?.then(resource => resource?.dispose?.());
  state.audio.delete(reference);
  state.audioErrors?.delete(reference);
  state.ready.delete(reference);
}

export function disposeSceneAudio(state) {
  state.bgmRequest?.abort();
  for (const reads of state.audioReads?.values() ?? []) reads.cancel();
  for (const pending of state.audio.values()) pending.then(resource => resource?.dispose?.());
  state.audio.clear();
  state.audioReads?.clear();
}
