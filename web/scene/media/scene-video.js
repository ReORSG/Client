import {UsmPlayer} from "../../video/usm-player.js";
import {imageGeometry, transform} from "../../graphics/scene-geometry.js";

export async function playSceneVideo(view, file, placement, layer, options) {
  if (!view.current || !view.audio || !Number.isInteger(layer) || layer < 0)
    throw new Error("Video placement is required");
  const state = view.current;
  const matrix = transform(placement);
  const reference = "video." + (++view.sequence);
  const isCurrent = () => view.current === state && !state.disposed;
  let surface = null;
  const player = new UsmPlayer(view.audio, {
    onError: detail => view.onError(detail, "VIDEO_PLAYBACK_FAILED"),
    onStatus: options.onStatus,
    onFrame(frame) {
      if (!isCurrent()) return;
      if (!surface || surface.width !== frame.displayWidth || surface.height !== frame.displayHeight) {
        if (surface) view.renderer.release(surface);
        surface = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
      }
      surface.getContext("2d").drawImage(frame, 0, 0);
      view.renderer.release(surface);
      view.dynamic.set(reference, {layer,
        node:{image:surface, geometry:imageGeometry(surface, {}), matrix, interactive:false}});
      view.refresh();
    },
  });
  const stop = player.stop.bind(player);
  player.stop = () => {
    stop();
    if (surface) view.renderer.release(surface);
    surface = null;
    view.dynamic.delete(reference);
    view.videos.delete(player);
    if (isCurrent()) view.refresh();
  };
  const reads = state.assets.trackAssetReads(state.signal);
  player.assetReads = reads;
  try {
    await state.assets.decodeVideo(file, reads.signal, blob => player.prepare(blob, options), () => player.stop());
    if (!isCurrent()) throw new Error("Stale video request");
    view.videos.add(player);
    await player.play();
    return player;
  } catch (error) {
    player.stop();
    view.videos.delete(player);
    throw error;
  } finally {
    reads.finish();
  }
}
