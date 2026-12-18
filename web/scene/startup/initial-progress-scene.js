import {AudioSystem} from "../../audio/audio-system.js";
import {WebGLRenderer} from "../../graphics/webgl-renderer.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {SceneAssets} from "../scene-assets.js";
import {SceneRuntime} from "../scene-runtime.js";
import {SceneView} from "../scene-view.js";

const PREVIEW_RENDER_FAILURES = new Set([
  "GRAPHICS_INTERRUPTED", "GRAPHICS_RESTORE_FAILED", "GRAPHICS_DRAW_FAILED", "SCENE_ANIMATION_FAILED",
]);

export async function displayInitialProgressScene(wasm, {
  canvas, indexBytes, index, sceneBytes, version, dictionary, readBuildAsset, closeBuildAssets, onError, signal,
}) {
  const sceneName = "scene_downloading";
  let audio, renderer, view, assets;
  let displaying = false;
  let disposed = false;
  const missingPaths = new Set();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", stopPreview);
    try {
      if (view) view.destroy();
      else renderer?.destroy();
    } finally {
      try { audio?.destroy(); }
      finally {
        try { assets?.invalidateDictionaries(); }
        finally {
          closeBuildAssets?.();
          canvas.hidden = true;
        }
      }
    }
  };
  const stopPreview = () => {
    try { dispose(); }
    catch (error) { onError(error.message, "INITIAL_PROGRESS_SCENE_CLOSE_FAILED"); }
  };
  const reportPreviewError = (detail, code) => {
    try { onError(detail, code); }
    finally {
      // Finish the current draw before cancelling any frame it scheduled.
      if (displaying && PREVIEW_RENDER_FAILURES.has(code)) queueMicrotask(stopPreview);
    }
  };
  try {
    const attempted = await boundary(async () => {
      signal?.throwIfAborted();
      const sceneIndex = index ?? JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(indexBytes));
      if (!dictionary || !readBuildAsset) return fail("初回準備画面の検証済み配布元がありません。");
      audio = new AudioSystem(onError);
      const source = new SceneAssets({
        audioDecoder:(data, assets) => audio.prepare({...data,persistKey:false}, assets),
        onUnavailableAsset:path => missingPaths.add(path),
        readBuildAsset,
      });
      assets = await source.forDictionaryGeneration(dictionary);
      signal?.throwIfAborted();
      canvas.hidden = false;
      renderer = new WebGLRenderer(canvas, reportPreviewError);
      view = new SceneView(renderer, assets, {audio, onError:reportPreviewError, requireVisibleAssets:true});
      const runtime = new SceneRuntime(wasm, view, async (name, readSignal) => {
        if (name === sceneName) return ok(sceneBytes);
        readSignal?.throwIfAborted();
        const entry = sceneIndex.scenes.find(entry => entry.scene_name === name);
        if (!entry) return fail("SceneがIndexに登録されていません。");
        const asset = await readBuildAsset(entry.path.slice(2));
        readSignal?.throwIfAborted();
        return ok(new Uint8Array(await asset.blob.arrayBuffer()));
      });
      try {
        const indexed = runtime.setIndex(sceneIndex);
        if (!indexed.ok) return indexed;
        const stage = signal && Object.assign(() => ok(null), {signal});
        return await runtime.transition(sceneName, version, assets.dictionaryGenerationId, undefined, stage);
      } finally {
        // The inert preview only keeps the SceneView after its single transition.
        runtime.release();
      }
    });
    const result = attempted.ok ? attempted.value : attempted;
    if (!result.ok) return Object.assign(result, {missingPaths});
    if (signal?.aborted) return {...fail("初回準備を中止しました。"), missingPaths};
    signal?.addEventListener("abort", stopPreview, {once:true});
    displaying = true;
    return ok(dispose);
  } finally {
    if (!displaying) stopPreview();
  }
}
