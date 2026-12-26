import {AudioSystem} from "../../audio/audio-system.js";
import {WebGLRenderer} from "../../graphics/webgl-renderer.js";
import {loadingGaugeGeometry} from "../../graphics/scene-geometry.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {SceneAssets} from "../assets/scene-assets.js";
import {SceneRuntime} from "../runtime/scene-runtime.js";
import {SceneView} from "../rendering/scene-view.js";
import {rasterizeSceneLabel} from "../rendering/scene-text.js";
import {readCachedRepairClientBuild} from "../../distribution/build/runtime/client-build-manifests.js";
import {readVerifiedFixedDistributionFile} from "../../distribution/distribution-downloads.js";

const PREVIEW_RENDER_FAILURES = new Set([
  "GRAPHICS_INTERRUPTED", "GRAPHICS_RESTORE_FAILED", "GRAPHICS_DRAW_FAILED", "SCENE_ANIMATION_FAILED",
]);
const activeProgressCanvases = new WeakSet();
// Progress is temporary and shares memory with the update validator on mobile devices.
const PROGRESS_MAX_DEVICE_PIXEL_RATIO = 1;

export async function displayActiveValidationProgress(wasm, build, scope, canvas, signal, onError) {
  const fixed = await readCachedRepairClientBuild(build, scope, signal);
  if (!fixed.ok) return fixed;
  const entries = new Map(fixed.value.files.map(entry => {
    const path = entry.path.slice(2);
    return [path, {...entry, path}];
  }));
  const read = async path => {
    signal?.throwIfAborted();
    const result = entries.has(path) ? await readVerifiedFixedDistributionFile(build, entries.get(path), "scene")
      : {...fail("進捗画面の配布ファイルがありません。"), path};
    signal?.throwIfAborted();
    return result;
  };
  const index = await read("assets/scene/scene_index.json");
  if (!index.ok) return index;
  const scene = await read("assets/scene/loading_assets.json");
  if (!scene.ok) return scene;
  const parsed = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(index.value));
  return displayInitialProgressScene(wasm, {canvas, index:parsed, sceneName:"loading_assets",
    sceneBytes:scene.value, version:build.manifestHash, dictionary:build.dictionary, signal,
    readScene:name => read(parsed.scenes.find(entry => entry.scene_name === name)?.path.slice(2)), onError,
  });
}

export async function withActiveValidationProgress({wasm, build, scope, canvas, signal, onProgress, onError}, run) {
  if (!canvas || !build || activeProgressCanvases.has(canvas)) return run(onProgress);
  activeProgressCanvases.add(canvas);
  let preview;
  let latest;
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, {once:true});
  if (signal?.aborted) stop();
  const opening = boundary(async () => {
    const activeScope = scope ?? (await navigator.serviceWorker.getRegistration())?.scope;
    if (!activeScope) return;
    const result = await displayActiveValidationProgress(wasm, build, activeScope, canvas, controller.signal, onError);
    if (!result.ok) return;
    if (controller.signal.aborted) { result.value(); return; }
    preview = result.value;
    if (latest) preview.updateProgress(...latest);
  });
  try {
    return await run((task, complete, total, bytes) => {
      onProgress?.(task, complete, total, bytes);
      latest = [complete, total, task];
      preview?.updateProgress(...latest);
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
    try { preview?.(); }
    finally {
      await opening;
      activeProgressCanvases.delete(canvas);
    }
  }
}

export async function displayInitialProgressScene(wasm, {
  canvas, indexBytes, index, sceneBytes, version, dictionary, readBuildAsset, closeBuildAssets, onError, signal,
  sceneName = "scene_downloading", progress, readScene,
}) {
  let audio, renderer, view, assets;
  let displaying = false;
  let disposed = false;
  let fullscreenPrepared = false;
  let progressFrame;
  let releaseFileProgress;
  const missingPaths = new Set();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", stopPreview);
    if (progressFrame !== undefined) cancelAnimationFrame(progressFrame);
    try {
      try { releaseFileProgress?.(); }
      finally {
        if (view) view.destroy();
        else renderer?.destroy();
      }
    } finally {
      try { audio?.destroy(); }
      finally {
        try { assets?.invalidateDictionaries(); }
        finally {
          try { closeBuildAssets?.(); }
          finally {
            canvas.hidden = true;
            if (renderer) { canvas.width = 0; canvas.height = 0; }
            if (fullscreenPrepared) {
              canvas.removeAttribute("data-loading-assets-ready");
              canvas.removeAttribute("data-loading-assets-preview");
            }
          }
        }
      }
    }
  };
  const stopPreview = () => {
    try { dispose(); }
    catch (error) { onError(error.message, "INITIAL_PROGRESS_SCENE_CLOSE_FAILED"); }
  };
  const reportPreviewError = (detail, code, failure) => {
    try { onError?.({scene:sceneName, stage:"draw_progress_scene", ...failure?.logContext,
      ...(typeof detail === "object" ? detail : {})}, code, failure?.exception); }
    finally {
      // Finish the current draw before cancelling any frame it scheduled.
      if (displaying && PREVIEW_RENDER_FAILURES.has(code)) queueMicrotask(stopPreview);
    }
  };
  try {
    const attempted = await boundary(async () => {
      signal?.throwIfAborted();
      const sceneIndex = index ?? JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(indexBytes));
      if (!dictionary || (!readBuildAsset && !readScene)) return fail("初回準備画面の検証済み配布元がありません。");
      audio = new AudioSystem(onError);
      const source = new SceneAssets({
        audioDecoder:(data, assets) => audio.prepare({...data,persistKey:false}, assets),
        onUnavailableAsset:path => missingPaths.add(path),
        readBuildAsset,
      });
      assets = await source.forDictionaryGeneration(dictionary);
      signal?.throwIfAborted();
      if (sceneName === "loading_assets") {
        // Establish the final viewport before the first draw, while leaving HTML progress visible.
        canvas.setAttribute("data-loading-assets-preview", "");
        fullscreenPrepared = true;
      }
      canvas.hidden = false;
      renderer = new WebGLRenderer(canvas, reportPreviewError, fullscreenPrepared
        ? {maxPixelRatio:PROGRESS_MAX_DEVICE_PIXEL_RATIO} : undefined);
      if (sceneName === "loading_assets") releaseFileProgress = installFileProgress(renderer, () => progress);
      view = new SceneView(renderer, assets, {audio, onError:reportPreviewError, requireVisibleAssets:true, boundedPreparation:true});
      const runtime = new SceneRuntime(wasm, view, async (name, readSignal) => {
        if (name === sceneName) return ok(sceneBytes);
        readSignal?.throwIfAborted();
        if (readScene) return readScene(name, readSignal);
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
    if (fullscreenPrepared) canvas.setAttribute("data-loading-assets-ready", "");
    dispose.updateProgress = (complete, total, task) => {
      if (sceneName !== "loading_assets" || disposed) return;
      if (progress?.complete === complete && progress?.total === total && progress?.task === task) return;
      progress = {complete, total, task};
      if (progressFrame !== undefined) return;
      progressFrame = requestAnimationFrame(() => {
        progressFrame = undefined;
        if (disposed) return;
        try { view.refresh(); }
        catch (exception) { reportPreviewError(exception.message, "GRAPHICS_DRAW_FAILED", {exception, logContext:exception.logContext}); }
      });
    };
    return ok(dispose);
  } finally {
    if (!displaying) stopPreview();
  }
}

function installFileProgress(renderer, readProgress) {
  const setNodes = renderer.setNodes.bind(renderer);
  const labels = new Map();
  function release(label) {
    renderer.release(label.image);
    label.image.width = 0;
    label.image.height = 0;
  }
  function drawLabel(nodes, frame, ref, text, below) {
    let label = labels.get(ref);
    if (label?.text !== text) {
      if (label) release(label);
      labels.delete(ref);
      if (!text) return;
      label = {...rasterizeSceneLabel({text, font_size:frame.geometry.height, color:"#ffffff"}, 0), text};
      labels.set(ref, label);
    }
    if (!label) return;
    const [a, b, c, d, x, y] = frame.matrix;
    // Align the adjacent edges in frame-local coordinates before applying the authored transform.
    const dx = below ? 0 : -(frame.geometry.width + label.geometry.width) / 2;
    const dy = below ? -(frame.geometry.height + label.geometry.height) / 2 : 0;
    nodes.push({...label, ref, matrix:[a, b, c, d, x + a * dx + c * dy, y + b * dx + d * dy], interactive:false});
  }
  renderer.setNodes = nodes => {
    const {complete, total, task} = readProgress() ?? {};
    const determinate = Number.isSafeInteger(total) && total >= 0 && Number.isSafeInteger(complete);
    const count = determinate ? Math.max(0, Math.min(complete, total)) : 0;
    const fraction = determinate && total > 0 ? count / total : 0;
    // The loading sprite includes the backdrop; the authored gauge locates its progress frame.
    const frame = nodes.find(node => node.ref === "ui.image.gage");
    const clipped = nodes.filter(node => fraction > 0 || node.ref !== "ui.image.gage").map(node => {
      if (node.ref !== "ui.image.gage") return node;
      return fraction === 1 ? node : {...node, geometry:loadingGaugeGeometry(node.geometry, fraction)};
    });
    if (frame) {
      drawLabel(clipped, frame, "file_progress_count", determinate ? `${count} / ${total}` : task ? "件数集計中" : "", false);
      drawLabel(clipped, frame, "file_progress_task", task ?? "", true);
    }
    return setNodes(clipped);
  };
  return () => { for (const label of labels.values()) release(label); labels.clear(); };
}
