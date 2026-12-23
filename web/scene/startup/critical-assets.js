import {rustCore} from "../../shared/rust-core.js";
import {fail, ok} from "../../shared/io.js";
import {confirmPlistSpriteFiles} from "../../graphics/atlas/plist-sprite.js";
import {confirmAnimationFiles} from "../../graphics/animation/animation-assets.js";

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

export function createCriticalSceneFileCheck(assets, signal) {
  const confirmedFiles = new Map();
  const checks = {
    bytes: assets.bytes?.bind(assets),
    paths: assets.paths?.bind(assets),
    canonicalAssetPath: assets.canonicalAssetPath?.bind(assets),
    openAnimationResolver: assets.openAnimationResolver?.bind(assets),
    file(path, options) {
      if (!confirmedFiles.has(path)) {
        confirmedFiles.set(path, Promise.resolve().then(() => assets.file(path, options)).then(() => undefined));
      }
      return confirmedFiles.get(path);
    },
  };
  return bindings => confirmBindings(bindings, checks, signal);
}

export function confirmCriticalSceneBindings(bindings, assets, signal) {
  return createCriticalSceneFileCheck(assets, signal)(bindings);
}

async function confirmBindings(bindings, checks, signal) {
  for (const {ref, animation, sources} of bindings) {
    signal?.throwIfAborted();
    try {
      for (const source of sources) {
        signal?.throwIfAborted();
        const path = source?.source?.plist ?? source?.file;
        if (typeof path !== "string") return {...fail(ref), code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        try {
          if (animation) await confirmAnimationFiles(source, checks, signal);
          else if (source.source) await confirmPlistSpriteFiles(source.source, checks, signal);
          else await checks.file(path, {signal});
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
