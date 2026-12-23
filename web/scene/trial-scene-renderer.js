import {connectTrialAssets} from "../distribution/build/trial/trial-asset-channel.js";
import {fail, ok} from "../shared/io.js";
import {setRustCore} from "../shared/rust-core.js";
import {setSceneIndex} from "./runtime/scene-schema.js";
import {prepareSceneRuntime} from "./startup/scene-startup.js";
import {TrialSceneAssets} from "./trial/trial-scene-assets.js";

function requireSuccess(result, diagnostic) {
  if (!result.ok) {
    const missing = result.code === "ASSET_LOCAL_MISSING" || result.exception?.supportCode === "ASSET_LOCAL_MISSING";
    const assetDiagnostic = result.exception?.logContext?.diagnostic;
    const failure = ["animation_atlas_invalid", "animation_plist_invalid", "animation_particle_invalid",
      "animation_dependency_missing", "animation_dependency_ambiguous", "animation_dependency_invalid"].includes(assetDiagnostic)
      ? assetDiagnostic : diagnostic;
    throw Object.assign(new Error(result.error), {
      diagnostic:missing ? "candidate_title_asset_missing" : failure,
      path:result.exception?.assetPath ?? result.path,
    });
  }
  return result.value;
}

export async function renderTrialTitle(wasm, {manifestHash, generation, index, title}, assetPort) {
  setRustCore(wasm);
  const channel = connectTrialAssets(assetPort);
  let view;
  let core;
  try {
    core = new wasm.SceneRuntimeCore();
    requireSuccess(setSceneIndex(core, index), "candidate_scene_index_invalid");
    const {runtime} = requireSuccess(await prepareSceneRuntime(wasm, {
      version:manifestHash,
      readScene:name => name === "title" ? ok(title) : fail("試験起動ではタイトル以外のSceneを読み込めません。"),
    }, {
      onView:value => { view = value; },
      onAudio:() => {},
      trial:true,
      core,
      createAssets:options => new TrialSceneAssets(options, channel.request, generation),
    }), "candidate_title_renderer_initialize_failed");
    requireSuccess(await runtime.transition("title", manifestHash, generation), "candidate_title_scene_prepare_failed");
  } finally {
    try { view?.destroy(); }
    finally {
      try { core?.free(); }
      finally { channel.close(); }
    }
  }
}
