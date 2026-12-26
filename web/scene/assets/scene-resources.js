import {backgroundGeometry, buttonGeometry, imageGeometry, windowGeometry, windowLayers} from "../../graphics/scene-geometry.js";
import {imageStateSources} from "./scene-image-source.js";
import {sceneImagePool} from "./image-pool.js";
import {disposeSceneLabels, prepareSceneLabels} from "../rendering/scene-text.js";
import {beginScenePhase, measureScenePhase} from "../runtime/scene-transition-timing.js";

export async function loadSceneModel(view, state, model, assets, schedule) {
  const images = [];
  const decoded = new Set();
  const sprites = new Map();
  let animation;
  let path = model.data.file;
  let committed = false;
  let accepting = true;
  const reads = assets.trackAssetReads?.(state.signal, schedule, model.ref);
  const pool = sceneImagePool(view, assets);
  model.assetReads = reads;
  const signal = reads?.signal ?? state.signal;
  const cancelled = () => state.disposed || signal?.aborted;
  const prepareImages = images => {
    const finish = beginScenePhase(state.timing, "texture_prepare", model.ref);
    try { view.renderer.prepareImages(images); }
    finally { finish(); }
  };
  try {
    if (cancelled()) return;
    if (model.kind === "animation") {
      animation = await measureScenePhase(state.timing, "visual_acquire", () =>
        assets.animation(signal ? {...model.data, signal} : model.data, assets.acquireSceneImage ? pool : undefined), model.ref);
      if (cancelled()) return;
      prepareImages(animation.images);
      state.animations.add(animation);
      model.animation = animation;
    } else {
      const read = async source => {
        if (cancelled()) return {};
        try {
          const lease = assets.acquireSceneImage
            ? await measureScenePhase(state.timing, "visual_acquire",
              () => assets.acquireSceneImage(source, {signal, pool}), model.ref)
            : pool.own(await measureScenePhase(state.timing, "visual_acquire",
              () => assets.image(source, {signal}), model.ref));
          if (!accepting || cancelled()) {
            lease.release();
            return {};
          }
          decoded.add(lease);
          return {image:lease.image};
        } catch (error) {
          return {failed:true, error};
        }
      };
      // Independent state/part reads become runnable together. Geometry and
      // diagnostics still consume their results in authored order.
      const states = imageStateSources(model).map(([key, parts]) => [key, parts, parts.map(read)]);
      for (const [key, parts, pending] of states) {
        const surfaces = [];
        for (const [index, source] of parts.entries()) {
          path = source.source?.plist ?? source.file;
          const result = await pending[index];
          if (cancelled()) return;
          if (result.failed) throw result.error;
          const image = result.image;
          images.push(image);
          surfaces.push(image);
        }
        sprites.set(key, spriteState(model, key, parts, surfaces));
      }
      prepareImages(images);
      for (const lease of decoded) state.images.add(lease);
      model.imageLeases = decoded;
      model.states = sprites;
    }
    prepareSceneLabels(view, state, model);
    state.ready.add(model.ref);
    committed = true;
  } catch (error) {
    if (cancelled()) return;
    model.error = String(error?.message ?? error);
    model.loadFailure = {exception:error, path:error?.assetPath ?? path, supportCode:error?.supportCode};
    if (!state.disposed && (view.isLayerCurrent?.(state) ?? view.current === state) && view.presentation(state).get(model.ref))
      view.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED",
        {...model.loadFailure, reference:model.ref, scene:state.scene.scene});
  } finally {
    accepting = false;
    if (!committed) {
      reads?.cancel();
      for (const lease of decoded) lease.release();
      if (animation) disposeAnimation(animation, view.renderer);
    } else reads?.finish();
  }
  if ((view.isLayerCurrent?.(state) ?? view.current === state) && !state.disposed) {
    try {
      view.refresh();
    } catch (exception) {
      view.onError(exception.message, "GRAPHICS_DRAW_FAILED",
        {exception, path, reference:model.ref, scene:state.scene.scene});
    }
  }
}

function spriteState(model, key, parts, surfaces) {
  const [source] = parts;
  const [image] = surfaces;
  if (parts.length > 1) {
    const {width,height,layers} = model.kind === "window" ? windowLayers(surfaces, model.data) : buttonGeometry(surfaces.map(surface => ({
      width:surface.width, height:surface.height,
    })), model.data, key);
    return {geometry:{width,height}, surfaces, layers:layers.map(([index, patch]) => ({
      image:surfaces[index], geometry:{width,height, patches:[patch]},
    }))};
  }
  let geometry;
  switch (model.kind) {
    case "background": geometry = backgroundGeometry(image); break;
    case "window": geometry = windowGeometry(image, model.data); break;
    default: geometry = imageGeometry(image, source);
  }
  return {image, geometry};
}

export function invalidateSceneModel(state, model, renderer) {
  model.assetReads?.cancel();
  if (model.animation) {
    disposeAnimation(model.animation, renderer, state.animations);
    model.animation = null;
  }
  for (const lease of model.imageLeases ?? []) {
    lease.release();
    state.images.delete(lease);
  }
  model.imageLeases = null;
  model.states.clear();
  model.labels = null;
  state.ready.delete(model.ref);
  model.pending = null;
  model.error = null;
  model.loadFailure = null;
}

export function disposeSceneVisuals(state, renderer) {
  for (const model of state.models.values()) model.assetReads?.cancel();
  for (const lease of state.images) lease.release();
  state.images.clear();
  for (const animation of state.animations) disposeAnimation(animation, renderer);
  state.animations.clear();
  disposeSceneLabels(state, renderer);
}

function disposeAnimation(animation, renderer, animations) {
  if (!animation.sharedImages) for (const image of animation.images) renderer.release(image);
  animations?.delete(animation);
  animation.dispose();
}
