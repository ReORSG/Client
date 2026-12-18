import {backgroundGeometry, buttonGeometry, imageGeometry, windowGeometry} from "../graphics/scene-geometry.js";
import {imageStateSources} from "./scene-image-source.js";

export async function loadSceneModel(view, state, model, assets, schedule) {
  const images = [];
  const decoded = new Set();
  const sprites = new Map();
  let animation;
  let path = model.data.file;
  let committed = false;
  let accepting = true;
  const reads = assets.trackAssetReads?.(state.signal, schedule, model.ref);
  model.assetReads = reads;
  const signal = reads?.signal ?? state.signal;
  const cancelled = () => state.disposed || signal?.aborted;
  try {
    if (cancelled()) return;
    if (model.kind === "animation") {
      animation = await assets.animation(signal ? {...model.data, signal} : model.data);
      if (cancelled()) return;
      view.renderer.prepareImages(animation.images);
      state.animations.add(animation);
      model.animation = animation;
    } else {
      const read = async source => {
        if (cancelled()) return {};
        try {
          const image = await assets.image(source, {signal});
          if (!accepting || cancelled()) {
            releaseImage(view.renderer, image);
            return {};
          }
          decoded.add(image);
          return {image};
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
      view.renderer.prepareImages(images);
      for (const image of images) state.images.add(image);
      model.states = sprites;
    }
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
      for (const image of decoded) releaseImage(view.renderer, image);
      if (animation) {
        for (const image of animation.images) view.renderer.release(image);
        animation.dispose();
      }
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
    const {width,height,layers} = buttonGeometry(surfaces.map(surface => ({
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

function releaseImage(renderer, image) {
  try { renderer.release(image); }
  finally { image.close?.(); }
}

export function invalidateSceneModel(state, model, renderer) {
  model.assetReads?.cancel();
  if (model.animation) {
    for (const image of model.animation.images) renderer.release(image);
    state.animations.delete(model.animation);
    model.animation.dispose();
    model.animation = null;
  }
  for (const {image, surfaces} of model.states.values()) {
    for (const surface of surfaces ?? [image]) {
      renderer.release(surface);
      state.images.delete(surface);
      surface.close?.();
    }
  }
  model.states.clear();
  state.ready.delete(model.ref);
  model.pending = null;
  model.error = null;
  model.loadFailure = null;
}

export function disposeSceneVisuals(state, renderer) {
  for (const model of state.models.values()) model.assetReads?.cancel();
  for (const image of state.images) {
    renderer.release(image);
    image.close?.();
  }
  state.images.clear();
  for (const animation of state.animations) {
    for (const image of animation.images) renderer.release(image);
    animation.dispose();
  }
  state.animations.clear();
}
