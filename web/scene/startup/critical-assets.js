import {rustCore} from "../../shared/rust-core.js";
import {fail, ok} from "../../shared/io.js";
import {confirmPlistSpriteFiles} from "../../graphics/atlas/plist-sprite.js";
import {confirmAnimationFiles} from "../../graphics/animation-assets.js";
import {imageParts, validateButtonImageStates} from "../scene-image-source.js";

export async function confirmCriticalSceneFiles(scene, assets, signal) {
  signal?.throwIfAborted();
  const core = new (rustCore().SceneViewCore)();
  let bindings;
  try {
    bindings = JSON.parse(core.call("criticalBindings", JSON.stringify([scene])));
  } finally {
    core.free();
  }
  if (!bindings.ok) return {...bindings, code:"SCENE_DATA_INVALID"};
  return confirmCriticalSceneBindings(bindings.value, assets, signal);
}

export async function confirmCriticalSceneBindings(bindings, assets, signal) {
  const confirmedFiles = new Set();
  for (const {ref, model, source} of bindings) {
    signal?.throwIfAborted();
    try {
      let sources = [source];
      if (model?.kind === "animation") sources = [model.data];
      else if (model) {
        validateButtonImageStates(model);
        sources = model.imageStates.flatMap(state => imageParts(model, state));
      }
      for (const source of sources) {
        signal?.throwIfAborted();
        const path = source?.source?.plist ?? source?.file;
        if (typeof path !== "string") return {...fail(ref), code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        try {
          if (model?.kind === "animation") await confirmAnimationFiles(source, assets, signal);
          else if (source.source) await confirmPlistSpriteFiles(source.source, assets, signal);
          else if (!confirmedFiles.has(path)) {
            await assets.file(path, {signal});
            confirmedFiles.add(path);
          }
        } catch (error) {
          signal?.throwIfAborted();
          return {...fail(error.message), exception:error, path:error.assetPath ?? path,
            code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      return {...fail(error.message), path:ref, code:"SCENE_DATA_INVALID"};
    }
  }
  signal?.throwIfAborted();
  return ok(null);
}
