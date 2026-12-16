import {backgroundGeometry, buttonGeometry, imageGeometry, windowGeometry} from "../graphics/scene-geometry.js";
import {imageParts, validateButtonImageStates} from "./scene-image-source.js";

export async function loadSceneModel(view, state, model, assets) {
  const images = [];
  const sprites = new Map();
  let animation;
  let path = model.data.file;
  let committed = false;
  const reads = assets.trackAssetReads?.(state.signal);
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
      validateButtonImageStates(model);
      for (const key of model.imageStates) {
        const parts = imageParts(model, key);
        const surfaces = [];
        for (const source of parts) {
          path = source.source?.plist ?? source.file;
          const image = await assets.image(source, {signal});
          images.push(image);
          surfaces.push(image);
          if (cancelled()) return;
        }
        const [source] = parts;
        const [image] = surfaces;
        if (parts.length > 1) {
          const {width,height,layers} = buttonGeometry(surfaces.map((surface, index) => ({
            width:surface.width, height:surface.height, uv:parts[index].uv,
          })), model.data.repeat_width, source.edge_layout);
          sprites.set(key, {geometry:{width,height}, surfaces, layers:layers.map(([index, patch]) => ({
            image:surfaces[index], geometry:{width,height, patches:[patch]},
          }))});
          continue;
        }
        let geometry;
        switch (model.kind) {
          case "background": geometry = backgroundGeometry(image); break;
          case "window": geometry = windowGeometry(image, model.data); break;
          default: geometry = imageGeometry(image, source);
        }
        sprites.set(key, {image, geometry});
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
    if (!state.disposed && view.current === state && view.presentation(state).get(model.ref))
      view.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED",
        {...model.loadFailure, reference:model.ref, scene:state.scene.scene});
  } finally {
    reads?.finish();
    if (!committed) {
      for (const image of images) {
        view.renderer.release(image);
        image.close?.();
      }
      if (animation) {
        for (const image of animation.images) view.renderer.release(image);
        animation.dispose();
      }
    }
  }
  if (view.current === state && !state.disposed) {
    try {
      view.refresh();
    } catch (exception) {
      view.onError(exception.message, "GRAPHICS_DRAW_FAILED",
        {exception, path, reference:model.ref, scene:state.scene.scene});
    }
  }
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
