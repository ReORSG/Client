import {connectTrialAssets} from "../data/client-build/trial-asset-channel.js";
import {fail, ok} from "../shared/io.js";
import {setRustCore} from "../shared/rust-core.js";
import {setSceneIndex} from "./scene-schema.js";
import {prepareSceneRuntime} from "./startup/scene-startup.js";
import {TrialSceneAssets} from "./trial-scene-assets.js";

function requireSuccess(result) {
  if (!result.ok) throw Object.assign(new Error(result.error), {diagnostic:result.diagnostic, path:result.path});
  return result.value;
}

export async function renderTrialTitle(wasm, {manifestHash, generation, index, title}, assetPort) {
  setRustCore(wasm);
  const channel = connectTrialAssets(assetPort);
  let view;
  let core;
  try {
    core = new wasm.SceneRuntimeCore();
    requireSuccess(setSceneIndex(core, index));
    const {runtime} = requireSuccess(await prepareSceneRuntime(wasm, {
      version:manifestHash,
      readScene:name => name === "title" ? ok(title) : fail("試験起動ではタイトル以外のSceneを読み込めません。"),
    }, {
      onView:value => { view = value; },
      onAudio:() => {},
      trial:true,
      core,
      createAssets:options => new TrialSceneAssets(options, channel.request, generation),
    }));
    requireSuccess(await runtime.transition("title", manifestHash, generation));
  } finally {
    try { view?.destroy(); }
    finally {
      try { core?.free(); }
      finally { channel.close(); }
    }
  }
}
