import {imageGeometry, textRaster} from "../../graphics/scene-geometry.js";

function configure(context, label) {
  context.font = `${label.font_size}px sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  context.fillStyle = label.color;
}

export function rasterizeSceneLabel(label, pixels) {
  const image = document.createElement("canvas");
  const measure = image.getContext("2d");
  if (!measure) throw new Error("Scene text rasterization is unavailable");
  configure(measure, label);
  const lines = label.text.split("\n");
  const metrics = lines.map(line => measure.measureText(line));
  const lineOffsets = metrics.map(value => label.align === "right" ? -value.actualBoundingBoxRight : 0);
  const ascent = Math.max(...metrics.map(value => value.fontBoundingBoxAscent ?? value.actualBoundingBoxAscent));
  const descent = Math.max(...metrics.map(value => value.fontBoundingBoxDescent ?? value.actualBoundingBoxDescent));
  // Match the shared scene label line-spacing rule, using the browser's measured font height.
  const spacing = Math.max(1, Math.floor(label.font_size / 5));
  const advance = Math.max(label.font_size, ascent + descent) + spacing;
  const bounds = [0, -ascent, 0, (lines.length - 1) * advance + descent];
  for (const [index, value] of metrics.entries()) {
    bounds[0] = Math.min(bounds[0], lineOffsets[index] - value.actualBoundingBoxLeft);
    bounds[1] = Math.min(bounds[1], index * advance - value.actualBoundingBoxAscent);
    bounds[2] = Math.max(bounds[2], lineOffsets[index] + value.actualBoundingBoxRight);
    bounds[3] = Math.max(bounds[3], index * advance + value.actualBoundingBoxDescent);
  }
  const raster = textRaster(bounds, pixels);
  [image.width, image.height] = raster.size;
  const context = image.getContext("2d");
  configure(context, label);
  for (const [index, line] of lines.entries()) {
    context.fillText(line, raster.drawOrigin[0] + lineOffsets[index], raster.drawOrigin[1] + index * advance);
  }
  return {image, geometry:imageGeometry(image, {}), pixels:raster.pixels,
    selectableText:{text:label.text, fontSize:label.font_size, advance, align:label.align}};
}

export function prepareSceneLabels(view, state, model) {
  if (!model.data.texts?.length) return;
  const cache = state.textRasters ??= new Map();
  model.labels = model.data.texts.map(label => {
    const key = JSON.stringify([label.text, label.font, label.font_size, label.color]);
    if (cache.has(key)) return cache.get(key);
    try {
      const raster = rasterizeSceneLabel(label, state.textRasterPixels ?? 0);
      view.renderer.prepareImages([raster.image]);
      state.textRasterPixels = raster.pixels;
      cache.set(key, raster);
      return raster;
    } catch (exception) {
      view.onError(exception.message, "SCENE_TEXT_RASTER_FAILED", {exception, reference:model.ref, scene:state.scene.scene});
      return null;
    }
  });
}

export function disposeSceneLabels(state, renderer) {
  for (const raster of state.textRasters?.values() ?? []) renderer.release(raster.image);
  state.textRasters?.clear();
  state.textRasterPixels = 0;
}
